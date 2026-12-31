import { randomUUID } from 'node:crypto';
import {
  importContextFingerprint,
  mapImportRow,
  normalizeShiftInput,
  assertShiftTimeSemantics,
  recordAuditEvent,
  createImportPublicationNotifications,
} from './data.js';
import { HttpError, requireRole, resolveEffectiveAccessScope } from './auth.js';
import { canUseFeature, requireFeature } from './plans.js';
import { getOperationalDate } from './operational-date.js';
import { createNewDraftFromVersionTx, loadRestBoundaryShifts, publishImportedPairsTx } from './scheduling.js';
import { ACTIONS, can } from './authorization.js';
import { WEEK_MODE, planAutoPublication } from './import-auto-publish-planner.js';
import { isImportAutoPublishEnabled } from './import-flags.js';
import { normalizeAnnotationItems } from './annotations.js';
import { assertSourceIdentifierTarget } from './employee-identifiers.js';
import { documentFingerprint } from './import-fingerprints.js';
import {
  IMPORT_DECISION,
  RECONCILIATION_OUTCOME as OUTCOME,
  WRITES_TO_DRAFT,
  classifyDocument,
  employeeBusinessKey,
  normalizeImportDecision,
  normalizeImportedCalendarRow,
  reconcileCurrentProposal,
  summarizeOutcomes,
} from '../../src/lib/calendar-import.js';

const hasImportDifferences = (outcomes) => outcomes.some((item) => item.outcome !== 'UNCHANGED');

const SOURCE_KINDS = new Set(['EMPLOYEE_CALENDAR_EXPORT', 'PUBLISHED_CALENDAR_EXPORT', 'TEAM_SCHEDULE_EXPORT', 'UNKNOWN']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// The existing database CHECK constraint is historical storage metadata. The API and resolver use neutral Planning names.
const DOCUMENT_CLASS_STORAGE = Object.freeze({
  PLANNING_DRAFT: 'COMPANY_PLAN',
  PLANNING_UPDATE: 'COMPANY_PLAN_UPDATE',
  HISTORICAL_CALENDAR: 'HISTORICAL_CALENDAR',
  UNDETERMINED: 'UNDETERMINED',
});
const storedDocumentClass = (value) => DOCUMENT_CLASS_STORAGE[value] ?? 'UNDETERMINED';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function requestError(status, message, code) {
  const error = new HttpError(status, message);
  if (code) error.code = code;
  return error;
}

const actorFromContext = (ctx) => ({
  userId: ctx.user?.id ?? null,
  role: ctx.role,
  employeeId: ctx.employeeId ?? null,
  plannerScopeType: ctx.plannerScopeType,
  scopedAreaId: ctx.scopedAreaId,
  scopedAreaIds: ctx.scopedAreaIds,
  scopedEmployeeIds: ctx.scopedEmployeeIds,
});

/**
 * Same frontier as classifyImportDates: `date >= cutoff` is FUTURE, `date < cutoff` is HISTORICAL. Dates are ISO
 * `YYYY-MM-DD` strings, so the lexical comparison is the calendar comparison.
 */
export function deleteTouchesFuture(rows, cutoff) {
  return rows.some((row) => {
    const date = String(row.date ?? '');
    if (!ISO_DATE_RE.test(date)) throw requestError(400, 'Invalid shift date in deleteIds target');
    return date >= cutoff;
  });
}

export function classifyImportDates(rawShifts, now = new Date()) {
  const cutoff = getOperationalDate(now);
  const shifts = rawShifts.map((raw) => {
    const shift = normalizeShiftInput(raw);
    if (!ISO_DATE_RE.test(shift.date)) throw requestError(400, 'Every imported shift needs a valid ISO date');
    const temporalClass = shift.date >= cutoff ? 'FUTURE' : 'HISTORICAL';
    try {
      assertShiftTimeSemantics(shift);
    } catch (error) {
      throw requestError(400, error.message, error.code);
    }
    if (temporalClass === 'FUTURE' && shift.startTime && !TIME_RE.test(shift.startTime)) {
      throw requestError(400, 'Every imported shift needs valid HH:mm times');
    }
    return { ...shift, temporalClass };
  });
  const hasHistorical = shifts.some((shift) => shift.temporalClass === 'HISTORICAL');
  const hasFuture = shifts.some((shift) => shift.temporalClass === 'FUTURE');
  return {
    classification: hasHistorical && hasFuture ? 'MIXED' : hasFuture ? 'FUTURE' : 'HISTORICAL',
    shifts,
    historical: shifts.filter((shift) => shift.temporalClass === 'HISTORICAL'),
    future: shifts.filter((shift) => shift.temporalClass === 'FUTURE'),
    cutoff,
  };
}

function startOfSchedulingWeek(date, weekStart) {
  const value = new Date(`${date}T00:00:00.000Z`);
  const day = value.getUTCDay();
  const offset = weekStart === 'sunday' ? -day : (day === 0 ? -6 : 1 - day);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function addDays(date, days) {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function distinct(values) {
  return [...new Set(values)].sort();
}

const assignmentIdentity = (shift) => [shift.employeeId, shift.date, shift.shiftType ?? '', shift.countsAsWork ?? '', shift.startTime, shift.endTime, shift.location].join('\u001f');

function validateUuid(value, field) {
  if (!UUID_RE.test(value)) throw requestError(400, `${field} must be a valid UUID`);
}

const toPlanRow = (shift) => ({
  date: shift.date,
  shiftType: shift.shiftType ?? shift.location,
  startTime: shift.startTime || null,
  endTime: shift.endTime || null,
  countsAsWork: shift.countsAsWork,
  dutyRole: shift.dutyRole ?? null,
});

/**
 * Everything that must be validated and resolved BEFORE any write: role, tenant, scope, employees,
 * temporal split. Shared by the read-only preview and the confirmation.
 */
async function prepareImport(sql, ctx, input, { requireDecision = true } = {}) {
  const rawShifts = Array.isArray(input.shifts) ? input.shifts : [];
  if (rawShifts.length === 0) throw requestError(400, 'At least one imported shift is required');
  const fileFingerprint = String(input.fileFingerprint ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(fileFingerprint)) {
    throw requestError(400, 'A SHA-256 fileFingerprint is required');
  }

  const defaultEmployeeId = String(input.employeeId ?? '').trim();
  const dated = classifyImportDates(rawShifts.map((raw) => ({ ...raw, employeeId: raw.employeeId || defaultEmployeeId })));
  if (dated.classification === 'HISTORICAL') {
    throw requestError(409, 'Historical imports must use the Safe Import confirmation path', 'HISTORICAL_IMPORT_USE_SAFE_PATH');
  }

  if (ctx.role === 'EMPLOYEE') {
    throw requestError(
      403,
      'Employees cannot create or update planning through self-import',
      'SELF_IMPORT_FUTURE_FORBIDDEN',
    );
  }

  // "publish" is the pre-rename wire value; it means: include the future rows in the PLAN (drafts), NEVER auto-publish (INV-06).
  const decision = normalizeImportDecision(input.futureConsent ?? input.importDecision);
  const autoPublish = decision === IMPORT_DECISION.HISTORICAL_AND_AUTO_PUBLISH;
  if (autoPublish && !isImportAutoPublishEnabled()) {
    throw requestError(409, 'Auto-publication is not enabled for this deployment; import as a planning draft instead', 'AUTO_PUBLISH_UNAVAILABLE');
  }
  if (requireDecision && decision !== IMPORT_DECISION.HISTORICAL_AND_PLAN && !autoPublish) {
    throw requestError(
      409,
      'Future rows need the explicit decision to create or update the planning',
      'FUTURE_IMPORT_CONSENT_REQUIRED',
    );
  }
  const weekStart = input.weekStart === 'sunday' ? 'sunday' : 'monday';

  // Canonical R2 capability mapping: ask the effective authorization model for the minimum PLANNER
  // capability instead of checking role === 'PLANNER'.
  try {
    requireRole(ctx, 'PLANNER');
  } catch {
    throw requestError(
      403,
      'This file contains future planning data, but your account cannot create or update the planning in this scope',
      'FUTURE_IMPORT_REQUIRES_PLANNING',
    );
  }

  const scope = await resolveEffectiveAccessScope(sql, ctx);
  const requestedAreaId = String(input.areaId ?? '').trim() || null;
  if (requestedAreaId) validateUuid(requestedAreaId, 'areaId');
  if (scope.type === 'AREA' && requestedAreaId && requestedAreaId !== scope.areaId) {
    throw requestError(403, 'Future assignments are outside your assigned area', 'SCOPE_FORBIDDEN');
  }

  let areaNameSnapshot = null;
  if (requestedAreaId) {
    const areaRows = await sql`
      SELECT id, name FROM areas
      WHERE id = ${requestedAreaId} AND organization_id = ${ctx.organizationId} AND active = TRUE
    `;
    if (areaRows.length === 0) throw requestError(403, 'Area does not belong to the organization', 'SCOPE_FORBIDDEN');
    areaNameSnapshot = areaRows[0].name;
  }

  const employeeIds = distinct(dated.shifts.map((shift) => shift.employeeId));
  for (const employeeId of employeeIds) validateUuid(employeeId, 'employeeId');
  if (employeeIds.length === 0) throw requestError(400, 'Every imported shift needs an employeeId');

  const employees = new Map();
  for (const employeeId of employeeIds) {
    const rows = await sql`
      SELECT id, status, area_id, external_employee_id, name
      FROM employees
      WHERE id = ${employeeId} AND organization_id = ${ctx.organizationId}
    `;
    if (rows.length === 0) throw requestError(403, 'Employee does not belong to the organization', 'TENANT_FORBIDDEN');
    if (rows[0].status !== 'active') throw requestError(409, 'Cannot import future shifts for an employee that is not active yet', 'EMPLOYEE_NOT_ACTIVE');
    if (scope.type === 'SELF' && employeeId !== scope.employeeId) {
      throw requestError(403, 'Future assignments are outside your employee scope', 'SCOPE_FORBIDDEN');
    }
    const periodRows = await sql`
      SELECT area_id FROM employee_area_periods
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND valid_from <= ${getOperationalDate()}::date
        AND (valid_to IS NULL OR valid_to >= ${getOperationalDate()}::date)
    `;
    const empAreaIds = periodRows.length > 0
      ? [...new Set(periodRows.map((r) => r.area_id))]
      : (rows[0].area_id ? [rows[0].area_id] : []);
    if (scope.type === 'AREAS' && !empAreaIds.some((id) => scope.areaIds.includes(id))) {
      throw requestError(403, 'Future assignments are outside your assigned areas', 'SCOPE_FORBIDDEN');
    }
    if (scope.type === 'EMPLOYEES' && !scope.employeeIds.includes(employeeId)) {
      throw requestError(403, 'Future assignments are outside your employee scope', 'SCOPE_FORBIDDEN');
    }
    if (scope.type === 'AREA' && !empAreaIds.includes(scope.areaId)) {
      throw requestError(403, 'Future assignments are outside your assigned area', 'SCOPE_FORBIDDEN');
    }
    if (requestedAreaId && !empAreaIds.includes(requestedAreaId)) {
      throw requestError(403, 'The import contains an employee outside its selected area', 'SCOPE_FORBIDDEN');
    }
    employees.set(employeeId, { ...rows[0], area_ids: empAreaIds });
  }

  // Auto-publication needs the effective PUBLISH capability over EVERY employee of the file (real scope, never role alone).
  const actor = actorFromContext(ctx);
  const unpublishable = employeeIds.filter((employeeId) => !can(actor, ACTIONS.PUBLISH, { employeeId, areaId: employees.get(employeeId)?.area_id ?? null }));
  const canAutoPublish = unpublishable.length === 0;
  if (autoPublish && !canAutoPublish) {
    throw requestError(403, 'You cannot publish the planning of every employee in this file', 'AUTO_PUBLISH_FORBIDDEN');
  }

  if (employeeIds.length > 1 && !canUseFeature(ctx.plan, 'multiEmployeeImport')) {
    requireFeature(ctx.plan, 'multiEmployeeImport', 'This plan cannot import future shifts for multiple employees');
  }

  // Source kind describes incoming data. It does not grant authority over CURRENT.
  const importMode = input.importMode === 'team' ? 'team' : 'individual';
  const sourceKind = SOURCE_KINDS.has(input.sourceKind) ? input.sourceKind : (importMode === 'team' ? 'TEAM_SCHEDULE_EXPORT' : 'UNKNOWN');
  const normalized = dated.shifts.map((shift, index) => ({
    ...shift,
    employeeId: shift.employeeId,
    areaId: requestedAreaId ?? employees.get(shift.employeeId)?.area_id ?? null,
    employeeKey: employeeBusinessKey({ externalEmployeeId: employees.get(shift.employeeId)?.external_employee_id, name: employees.get(shift.employeeId)?.name }) ?? `uuid:${shift.employeeId}`,
    annotations: Array.isArray(rawShifts[index]?.annotations) ? rawShifts[index].annotations : [],
  }));
  // Informational annotations (DCF, observations) that came with the rows; validated, never interpreted as hours.
  const annotationItems = [];
  for (const shift of normalized) {
    for (const annotation of shift.annotations) annotationItems.push({ employeeId: shift.employeeId, ...annotation, date: shift.date });
  }
  // Top-level list: annotations of EVERY row of the document, including rows already in the calendar.
  for (const annotation of Array.isArray(input.annotations) ? input.annotations : []) {
    annotationItems.push({ ...annotation, employeeId: annotation.employeeId || defaultEmployeeId });
  }
  const annotationsByEmployee = new Map();
  for (const employeeId of employeeIds) {
    const own = annotationItems.filter((item) => item.employeeId === employeeId);
    if (own.length) annotationsByEmployee.set(employeeId, normalizeAnnotationItems(own));
  }

  return {
    dated, decision, autoPublish, canAutoPublish, weekStart, scope, requestedAreaId, areaNameSnapshot, employeeIds, employees,
    normalized, fileFingerprint, sourceKind, annotationsByEmployee,
    future: normalized.filter((shift) => shift.temporalClass === 'FUTURE'),
    historical: normalized.filter((shift) => shift.temporalClass === 'HISTORICAL'),
    importMode,
    periodKind: input.periodKind === 'multi' ? 'multi' : 'single',
  };
}

/** Current calendar and proposed incoming rows. Read-only. */
async function evaluatePlan(sql, ctx, prepared, deleteIds) {
  const { normalized, requestedAreaId, employeeIds, dated } = prepared;
  const dates = normalized.map((shift) => shift.date).sort();
  const from = dates[0];
  const to = dates[dates.length - 1];


  // Effective = what the operation currently has: draft assignments (incl. planner edits) win over published shifts.
  const keyByEmployee = new Map(normalized.map((shift) => [shift.employeeId, shift.employeeKey]));
  const shiftRows = await sql`
    SELECT id, employee_id, TO_CHAR(date, 'YYYY-MM-DD') AS date, start_time, end_time, shift_type, location, counts_as_work, duty_role, layer, provenance, import_id, time_off_request_id
    FROM shifts
    WHERE organization_id = ${ctx.organizationId} AND employee_id = ANY(${employeeIds}::uuid[])
      AND date BETWEEN ${from} AND ${to} AND effective_state = 'EFFECTIVE'
      AND NOT (id = ANY(${deleteIds}::uuid[]))
  `;
  const draftRows = await sql`
    SELECT sa.employee_id, TO_CHAR(sa.date, 'YYYY-MM-DD') AS date, sa.start_time, sa.end_time, sa.shift_type, sa.location, sa.counts_as_work
    FROM shift_assignments sa
    JOIN schedule_versions sv ON sv.id = sa.schedule_version_id AND sv.status = 'DRAFT'
    JOIN schedules s ON s.id = sv.schedule_id
    WHERE s.organization_id = ${ctx.organizationId} AND sa.employee_id = ANY(${employeeIds}::uuid[])
      AND sa.date BETWEEN ${from} AND ${to}
  `;
  const effectiveByDay = new Map();
  const put = (map, employeeId, date, row) => {
    const key = `${employeeId}|${date}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  };
  const draftByDay = new Map();
  for (const row of draftRows) put(draftByDay, row.employee_id, row.date, toPlanRow({ ...row, shiftType: row.shift_type, startTime: row.start_time, endTime: row.end_time, countsAsWork: row.counts_as_work }));
  for (const row of shiftRows) put(effectiveByDay, row.employee_id, row.date, toPlanRow({ ...row, shiftType: row.shift_type, startTime: row.start_time, endTime: row.end_time, countsAsWork: row.counts_as_work, dutyRole: row.duty_role }));
  const effective = [];
  for (const [key, rows] of new Map([...effectiveByDay, ...draftByDay])) {
    const [employeeId] = key.split('|');
    for (const row of rows) effective.push({ employeeKey: keyByEmployee.get(employeeId), row });
  }

  const next = normalized.map((shift) => ({ employeeKey: shift.employeeKey, row: toPlanRow(shift), annotations: shift.annotations }));
  const effectiveRowIdsByDay = new Map();
  for (const row of shiftRows) {
    const key = `${keyByEmployee.get(row.employee_id)}\u001f${row.date}`;
    if (!effectiveRowIdsByDay.has(key)) effectiveRowIdsByDay.set(key, []);
    effectiveRowIdsByDay.get(key).push(row.id);
  }
  // Days already awaiting reconciliation are never resolved by an import.
  const pending = await sql`
    SELECT DISTINCT employee_id, TO_CHAR(date, 'YYYY-MM-DD') AS date
    FROM shifts
    WHERE organization_id = ${ctx.organizationId} AND employee_id = ANY(${employeeIds}::uuid[])
      AND date BETWEEN ${from} AND ${to} AND effective_state = 'REQUIRES_REVIEW'
  `;
  const reviewDays = new Set(pending.map((row) => `${keyByEmployee.get(row.employee_id)}\u001f${row.date}`));
  // Auto-publication inputs (read-only): provenance of CURRENT per pair and pending change requests on those pairs (OD-05).
  const currentByDay = new Map();
  for (const row of shiftRows) {
    const key = `${row.employee_id}|${row.date}`;
    if (!currentByDay.has(key)) currentByDay.set(key, []);
    currentByDay.get(key).push({ provenance: row.provenance ?? null, importId: row.import_id ?? null });
  }
  let pendingModificationDays = new Set();
  if (prepared.canAutoPublish && isImportAutoPublishEnabled()) {
    const pendingRequests = await sql`
      SELECT DISTINCT cr.employee_id, TO_CHAR(sh.date, 'YYYY-MM-DD') AS date
      FROM change_requests cr
      JOIN shifts sh ON sh.id = cr.shift_id AND sh.employee_id = cr.employee_id
      WHERE cr.organization_id = ${ctx.organizationId} AND cr.status = 'PENDING'
        AND cr.employee_id = ANY(${employeeIds}::uuid[]) AND sh.date BETWEEN ${from} AND ${to}
    `;
    pendingModificationDays = new Set(pendingRequests.map((row) => `${row.employee_id}|${row.date}`));
  }
  // Approved vacations are protected from the SHIFTS rows themselves, not from whichever draft wins the key above (spec §4.4.3).
  const protectedDays = new Set(shiftRows.filter((row) => row.time_off_request_id).map((row) => `${keyByEmployee.get(row.employee_id)}\u001f${row.date}`));
  const outcomes = reconcileCurrentProposal({ proposed: next, current: effective, today: dated.cutoff, reviewDays, protectedDays });
  const summary = summarizeOutcomes(outcomes);
  // Future rows feed Planning drafts; historical candidates remain separate.
  return {
    from, to, outcomes, summary, planEntryCount: normalized.length, effectiveRowIdsByDay, currentByDay, pendingModificationDays,
    hasExistingSchedule: effective.length > 0,
    documentFingerprint: documentFingerprint(next, { importMode: prepared.importMode, periodKind: prepared.periodKind, periodYear: null, periodMonth: null }),
  };
}

/** Current/proposed comparison counts shown in the Planning import preview. */
const outcomeCounts = (summary) => ({
  new: summary.new, unchanged: summary.unchanged, modified: summary.modified,
  requiresReview: summary.requiresReview,
  protectedConflicts: summary.protectedConflicts ?? 0,
});


/**
 * G7: the worked assignments an employee has on the day before / after a planning week. Source of truth is the EFFECTIVE calendar,
 * except for the pairs this very file replaces: for those, the file's own rows (any week of the batch) are the future state.
 */
async function loadAdjacentWeekAssignments(sql, ctx, week, byWeek) {
  const employeeIds = [...new Set(week.fileDays.map((day) => day.employeeId))];
  if (employeeIds.length === 0) return [];
  const periodEnd = addDays(week.periodStart, 6);
  const edgeDays = new Set([addDays(week.periodStart, -1), addDays(periodEnd, 1)]);
  const replaced = new Set();
  const incoming = [];
  for (const other of byWeek.values()) {
    for (const day of other.fileDays) {
      if (!edgeDays.has(day.date) || !employeeIds.includes(day.employeeId)) continue;
      if (day.outcome === 'NEW' || day.outcome === 'MODIFIED') {
        replaced.add(pairKeyOf(day.employeeId, day.date));
        incoming.push(...day.rows.map((row) => ({ ...row, employeeId: day.employeeId, date: day.date })));
      }
    }
  }
  const effective = await loadRestBoundaryShifts(sql, { organizationId: ctx.organizationId, employeeIds, periodStart: week.periodStart, periodEnd });
  return [...effective.filter((row) => !replaced.has(pairKeyOf(row.employee_id, row.date))), ...incoming];
}

/**
 * Auto-publication plan per planning week. Read-only: loads the week's DRAFT and latest published base, runs the pure planner
 * and returns `Map<weekKey, { periodStart, areaId, mode, publishPairs, retainPairs, reviewPairs, scheduleId, ... }>`.
 */
async function planAutoPublishWeeks(sql, ctx, prepared, evaluation) {
  const { normalized, weekStart, dated } = prepared;
  const employeeByKey = new Map(normalized.map((shift) => [shift.employeeKey, shift]));
  const byWeek = new Map();
  for (const item of evaluation.outcomes) {
    if (item.retrospective || item.date < dated.cutoff) continue; // INV-05: the past never goes through Planning
    const sample = employeeByKey.get(item.employeeKey);
    if (!sample) continue;
    const periodStart = startOfSchedulingWeek(item.date, weekStart);
    const areaId = sample.areaId ?? null;
    const key = `${periodStart}:${areaId ?? 'global'}`;
    if (!byWeek.has(key)) byWeek.set(key, { periodStart, areaId, fileDays: [] });
    byWeek.get(key).fileDays.push({ employeeId: sample.employeeId, date: item.date, outcome: item.outcome, ...(item.reasonCode ? { reasonCode: item.reasonCode } : {}), rows: item.next ?? [] });
  }
  const plans = new Map();
  for (const [key, week] of byWeek) {
    const versions = await sql`
      SELECT sv.id AS version_id, sv.status, s.id AS schedule_id
      FROM schedules s
      JOIN schedule_versions sv ON sv.schedule_id = s.id
      WHERE s.organization_id = ${ctx.organizationId} AND s.area_id IS NOT DISTINCT FROM ${week.areaId}
        AND s.period_start = ${week.periodStart}
      ORDER BY sv.version_number DESC
    `;
    const draft = versions.find((row) => row.status === 'DRAFT') ?? null;
    const base = versions.find((row) => row.status !== 'DRAFT') ?? null;
    const versionIds = [draft?.version_id, base?.version_id].filter(Boolean);
    const assignments = versionIds.length
      ? await sql`
        SELECT schedule_version_id, employee_id, TO_CHAR(date, 'YYYY-MM-DD') AS date, import_id, start_time, end_time, shift_type, counts_as_work
        FROM shift_assignments WHERE schedule_version_id = ANY(${versionIds}::uuid[])
      `
      : [];
    const boundaryAssignments = await loadAdjacentWeekAssignments(sql, ctx, week, byWeek);
    const result = planAutoPublication({
      boundaryAssignments,
      periodStart: week.periodStart,
      areaId: week.areaId,
      fileDays: week.fileDays,
      draftAssignments: assignments.filter((row) => row.schedule_version_id === draft?.version_id),
      baseAssignments: assignments.filter((row) => row.schedule_version_id === base?.version_id),
      currentByDay: evaluation.currentByDay,
      pendingModificationDays: evaluation.pendingModificationDays,
    });
    plans.set(key, { periodStart: week.periodStart, areaId: week.areaId, ...result });
  }
  return plans;
}

const pairKeyOf = (employeeId, date) => `${employeeId}|${date}`;

/** Compact, serialisable view of a week plan for the API (preview and result). */
function summarizeWeekPlan(plan) {
  return {
    periodStart: plan.periodStart, areaId: plan.areaId, mode: plan.mode,
    publishCount: plan.publishPairs.length, retainCount: plan.retainPairs.length,
  };
}

/**
 * Read-only preview of what confirming this document would do: classification, counts and the
 * CURRENT / incoming comparison. Performs ZERO writes.
 */
export async function previewFutureImport(sql, ctx, input = {}) {
  const prepared = await prepareImport(sql, ctx, input, { requireDecision: false });
  const deleteIds = distinct((Array.isArray(input.deleteIds) ? input.deleteIds : []).map((id) => String(id ?? '').trim()).filter(Boolean));
  for (const id of deleteIds) validateUuid(id, 'deleteIds');
  const evaluation = await evaluatePlan(sql, ctx, prepared, deleteIds);
  const document = classifyDocument({
    temporal: prepared.dated.classification, employeeCount: prepared.employeeIds.length,
    hasExistingSchedule: evaluation.hasExistingSchedule, rowCount: prepared.normalized.length,
  });
  const weeks = distinct(prepared.future.map((shift) => startOfSchedulingWeek(shift.date, prepared.weekStart)));
  // `autoPublish` stays the boolean `false` (legacy shape) while the deployment keeps auto-publication off; clients tolerate both.
  let autoPublish = false;
  if (isImportAutoPublishEnabled()) {
    if (!prepared.canAutoPublish) {
      autoPublish = { eligible: false, reasons: ['AUTO_PUBLISH_FORBIDDEN'], willPublishShiftCount: 0, weeks: [], willRetain: [], reviewConflicts: [] };
    } else {
      const plans = [...(await planAutoPublishWeeks(sql, ctx, prepared, evaluation)).values()];
      autoPublish = {
        eligible: true,
        // Rows of the file that would become published shifts (a day may hold more than one row).
        willPublishShiftCount: prepared.future.filter((shift) => plans.some((plan) => plan.publishPairs.some((pair) => pair.employeeId === shift.employeeId && pair.date === shift.date))).length,
        weeks: plans.map(summarizeWeekPlan),
        willRetain: plans.flatMap((plan) => plan.retainPairs),
        reviewConflicts: plans.flatMap((plan) => plan.reviewPairs),
      };
    }
  }
  return {
    classification: prepared.dated.classification,
    cutoff: prepared.dated.cutoff,
    document,
    historicalCount: prepared.historical.length,
    futureCount: prepared.future.length,
    employeeCount: prepared.employeeIds.length,
    plan: {
      changes: outcomeCounts(evaluation.summary),
      weeksAffected: weeks,
    },
    autoPublish,
  };
}

/**
 * Confirm a FUTURE or MIXED import that includes the planning decision, as one database transaction.
 *
 * - Creates / updates the PLAN: schedule DRAFT versions + assignments. `historical-and-plan` (and the legacy `publish`) NEVER publish; publication is
 *   an explicit, separate Scheduling action.
 * - Historical rows are compared with CURRENT shifts; differences remain proposals until a user decides.
 * - Future rows create or update Planning drafts and create no plan revisions. Only the explicit `historical-and-auto-publish`
 *   decision (behind IMPORT_AUTO_PUBLISH_ENABLED) publishes, granularly, through publishImportedPairsTx; everything else stays a draft.
 * - Idempotency of the EFFECT: the same file with a DIFFERENT decision still applies what is pending.
 */
export async function confirmFutureImport(sql, ctx, input = {}) {
  const prepared = await prepareImport(sql, ctx, input);
  const {
    dated, decision, weekStart, scope, requestedAreaId, areaNameSnapshot, employeeIds, normalized, future, historical, fileFingerprint,
    importMode, periodKind,
  } = prepared;

  const effectiveImportEmployeeId = employeeIds[0];
  if (importMode !== 'team' && input.sourceSystem && input.sourceIdentifier) {
    await assertSourceIdentifierTarget(sql, ctx, { sourceSystem: input.sourceSystem, sourceIdentifier: input.sourceIdentifier, employeeId: effectiveImportEmployeeId });
  }
  const contextFingerprint = importContextFingerprint({
    sourceFormat: String(input.sourceFormat ?? ''),
    periodYear: input.periodYear ?? null,
    periodMonth: input.periodMonth ?? null,
    importMode,
    periodKind,
    areaId: requestedAreaId,
    employeeIds,
  });
  const existingImport = (await sql`
    SELECT id, deleted_at, import_decision
    FROM imports
    WHERE organization_id = ${ctx.organizationId}
      AND employee_id = ${effectiveImportEmployeeId}
      AND file_fingerprint = ${fileFingerprint}
      AND context_fingerprint = ${contextFingerprint}
    ORDER BY created_at ASC LIMIT 1
  `)[0] ?? null;
  if (existingImport?.deleted_at) {
    throw requestError(409, 'This import was already deleted and cannot be replayed', 'IMPORT_ALREADY_DELETED');
  }

  const deleteIds = distinct((Array.isArray(input.deleteIds) ? input.deleteIds : []).map((id) => String(id ?? '').trim()).filter(Boolean));
  for (const id of deleteIds) validateUuid(id, 'deleteIds');
  if (deleteIds.length > 0) {
    // ISO text straight from PostgreSQL (never a runtime Date/stringified value), compared with the product's frontier.
    const existingDeletes = await sql`
      SELECT id, TO_CHAR(date, 'YYYY-MM-DD') AS date FROM shifts
      WHERE organization_id = ${ctx.organizationId} AND id = ANY(${deleteIds}::uuid[])
    `;
    if (deleteTouchesFuture(existingDeletes, dated.cutoff)) {
      throw requestError(409, 'Future historical rows cannot be deleted through import confirmation', 'FUTURE_DELETE_FORBIDDEN');
    }
  }

  const evaluation = await evaluatePlan(sql, ctx, prepared, deleteIds);
  const document = classifyDocument({
    temporal: dated.classification, employeeCount: employeeIds.length, hasExistingSchedule: evaluation.hasExistingSchedule, rowCount: normalized.length,
  });

  // --- idempotency of the EFFECT (never of the file alone) -------------------------------------------------
  const planApplied = existingImport
    ? Number((await sql`SELECT COUNT(*)::integer AS n FROM shift_assignments WHERE import_id = ${existingImport.id}`)[0]?.n ?? 0) > 0
    : false;
  // The exact same file may have been imported before with another effect (e.g. historical-only through the
  // Safe Import path, which uses a different context key): that must never block the plan decision.
  const priorSameFile = existingImport ?? (await sql`
    SELECT id, import_decision FROM imports
    WHERE organization_id = ${ctx.organizationId} AND employee_id = ${effectiveImportEmployeeId}
      AND file_fingerprint = ${fileFingerprint} AND deleted_at IS NULL AND reverted_at IS NULL
    ORDER BY created_at ASC LIMIT 1
  `)[0] ?? null;
  const sameFileDifferentDecision = Boolean(priorSameFile) && !planApplied && ![IMPORT_DECISION.HISTORICAL_AND_PLAN, IMPORT_DECISION.HISTORICAL_AND_AUTO_PUBLISH].includes(priorSameFile.import_decision);
  const hasPlanRows = evaluation.planEntryCount > 0;
  const planChanged = hasPlanRows && hasImportDifferences(evaluation.outcomes);
  let duplicateKind = null;
  if (existingImport && planApplied && !planChanged) duplicateKind = 'DUPLICATE_FILE';
  else if (hasPlanRows && !planChanged) {
    const sameDocument = (await sql`
      SELECT 1 AS found FROM imports
      WHERE organization_id = ${ctx.organizationId} AND document_fingerprint = ${evaluation.documentFingerprint}
        AND import_decision IN (${IMPORT_DECISION.HISTORICAL_AND_PLAN}, ${IMPORT_DECISION.HISTORICAL_AND_AUTO_PUBLISH}) AND deleted_at IS NULL AND reverted_at IS NULL LIMIT 1
    `).length > 0;
    duplicateKind = sameDocument ? 'DUPLICATE_DOCUMENT' : 'DUPLICATE_PLAN';
  }

  const weeks = new Map();
  for (const shift of future) {
    const periodStart = startOfSchedulingWeek(shift.date, weekStart);
    const key = `${periodStart}:${shift.areaId ?? 'global'}`;
    if (!weeks.has(key)) weeks.set(key, { periodStart, areaId: shift.areaId ?? null });
  }

  // Which rows are written: only the safe outcomes become plan / effective rows.
  const outcomeByDay = new Map(evaluation.outcomes.map((item) => [`${item.employeeKey}\u001f${item.date}`, item.outcome]));
  const outcomeOf = (shift) => outcomeByDay.get(`${shift.employeeKey}\u001f${shift.date}`);
  const candidateFuture = duplicateKind === 'DUPLICATE_FILE' ? [] : future.filter((shift) => WRITES_TO_DRAFT.has(outcomeOf(shift)));
  // Auto-publication: the pure planner decides per week which pairs may be published; the rest is retained (spec §2.2, §4.1.3).
  const autoPlans = prepared.autoPublish && duplicateKind !== 'DUPLICATE_FILE'
    ? await planAutoPublishWeeks(sql, ctx, prepared, evaluation)
    : new Map();
  const weekKeyOf = (shift) => `${startOfSchedulingWeek(shift.date, weekStart)}:${shift.areaId ?? 'global'}`;
  const publishesWeek = (plan) => Boolean(plan) && (plan.mode === WEEK_MODE.PUBLISH || plan.mode === WEEK_MODE.SPLIT);
  const isPublishPair = (shift) => {
    const plan = autoPlans.get(weekKeyOf(shift));
    return !publishesWeek(plan) || plan.publishPairs.some((pair) => pair.employeeId === shift.employeeId && pair.date === shift.date);
  };
  // `futureToDraft` feeds the draft that is published (PUBLISH/SPLIT weeks) or kept as a plain draft (every other mode).
  const futureToDraft = candidateFuture.filter(isPublishPair);
  // Retained pairs of a SPLIT week are NEVER inserted into the version being published (no insert-then-delete, reversible).
  const futureRetained = candidateFuture.filter((shift) => !isPublishPair(shift));
  const allModifiedDays = duplicateKind === 'DUPLICATE_FILE' ? [] : evaluation.outcomes.filter((item) => item.outcome === OUTCOME.MODIFIED);
  const sampleOfDay = (day) => future.find((shift) => shift.employeeKey === day.employeeKey && shift.date === day.date);
  const replaceDays = allModifiedDays.filter((day) => { const sample = sampleOfDay(day); return sample && isPublishPair(sample); });
  const replaceRetainedDays = allModifiedDays.filter((day) => { const sample = sampleOfDay(day); return sample && !isPublishPair(sample); });
  const reviewRows = duplicateKind === 'DUPLICATE_FILE' ? [] : normalized.filter((shift) => outcomeOf(shift) === OUTCOME.REQUIRES_REVIEW);
  const historicalToWrite = duplicateKind === 'DUPLICATE_FILE' ? [] : historical.filter((shift) => outcomeOf(shift) === OUTCOME.NEW);
  // Historical differences are pending proposals; no current calendar rows are superseded during import.

  const groupsToWrite = new Map();
  for (const shift of futureToDraft) {
    const periodStart = startOfSchedulingWeek(shift.date, weekStart);
    const key = `${periodStart}:${shift.areaId ?? 'global'}`;
    if (!groupsToWrite.has(key)) groupsToWrite.set(key, { periodStart, areaId: shift.areaId ?? null, shifts: [] });
    groupsToWrite.get(key).shifts.push(shift);
  }
  const groupList = [...groupsToWrite.values()];
  const scheduleIds = new Map();
  for (const group of groupList) {
    const key = `${group.periodStart}:${group.areaId ?? 'global'}`;
    const current = await sql`
      SELECT s.id AS schedule_id, sv.id AS version_id, sv.status
      FROM schedules s
      LEFT JOIN schedule_versions sv ON sv.schedule_id = s.id AND sv.status IN ('DRAFT', 'PUBLISHED', 'LOCKED', 'COMPLETED')
      WHERE s.organization_id = ${ctx.organizationId} AND s.area_id IS NOT DISTINCT FROM ${group.areaId}
        AND s.period_start = ${group.periodStart}
      ORDER BY (sv.status = 'DRAFT') DESC NULLS LAST, sv.version_number DESC NULLS LAST LIMIT 1
    `;
    const row = current[0];
    scheduleIds.set(key, {
      scheduleId: row?.schedule_id ?? randomUUID(),
      // An existing Planning DRAFT is updated in place.
      versionId: row?.status === 'DRAFT' ? row.version_id : randomUUID(),
      existingDraft: row?.status === 'DRAFT',
      sourceVersionId: row && row.status !== 'DRAFT' ? row.version_id : null,
      nextDraftId: randomUUID(),
    });
  }

  const importId = randomUUID();
  const importDecisionToStore = prepared.autoPublish ? IMPORT_DECISION.HISTORICAL_AND_AUTO_PUBLISH : IMPORT_DECISION.HISTORICAL_AND_PLAN;
  const importRef = { employeeId: effectiveImportEmployeeId, fileFingerprint, contextFingerprint };
  const labels = [];
  const queries = [];
  labels.push('import');
  queries.push((txn) => txn`
    WITH inserted AS (
      INSERT INTO imports (
        id, organization_id, imported_by_user_id, employee_id, file_name, source_format,
        period_year, period_month, status, area_id, import_mode, period_kind,
        period_label, scope_type, area_name_snapshot, employee_count, shift_count,
        created_shift_count, existing_shift_count, file_fingerprint, context_fingerprint,
        document_fingerprint, plan_fingerprint, import_decision, document_class, temporal_class, duplicate_kind
      ) VALUES (
        ${importId}, ${ctx.organizationId}, ${ctx.user.id}, ${effectiveImportEmployeeId},
        ${String(input.fileName ?? '')}, ${String(input.sourceFormat ?? '')}, ${input.periodYear ?? null},
        ${input.periodMonth ?? null}, 'completed', ${requestedAreaId}, ${importMode},
        ${periodKind}, ${String(input.periodLabel ?? '').trim()}, ${requestedAreaId ? 'area' : 'global'},
        ${areaNameSnapshot}, ${employeeIds.length}, ${normalized.length},
        0, 0, ${fileFingerprint}, ${contextFingerprint},
        ${evaluation.documentFingerprint}, NULL, ${importDecisionToStore},
        ${storedDocumentClass(document.documentClass)}, ${dated.classification}, ${duplicateKind === 'DUPLICATE_FILE' ? null : duplicateKind}
      )
      ON CONFLICT (organization_id, employee_id, file_fingerprint, context_fingerprint)
      WHERE employee_id IS NOT NULL AND file_fingerprint IS NOT NULL AND context_fingerprint IS NOT NULL
      DO NOTHING
      RETURNING id, TRUE AS inserted
    )
    SELECT id, inserted FROM inserted
    UNION ALL
    SELECT id, FALSE FROM imports
    WHERE organization_id = ${ctx.organizationId}
      AND employee_id = ${effectiveImportEmployeeId}
      AND file_fingerprint = ${fileFingerprint}
      AND context_fingerprint = ${contextFingerprint}
      AND NOT EXISTS (SELECT 1 FROM inserted)
    ORDER BY inserted DESC
    LIMIT 1
  `);
  // From here on every row this transaction writes is attributed to the import by the effect-ledger triggers (BEFORE/AFTER in the
  // SAME transaction), and the organization's ledger writers are serialized with reversions.
  labels.push('ledger-lock');
  queries.push((txn) => txn`SELECT pg_advisory_xact_lock(hashtextextended(${`import-ledger:${ctx.organizationId}`}, 0))`);
  labels.push('ledger-context');
  queries.push((txn) => txn`
    SELECT set_config('app.import_id', (
      SELECT id::text FROM imports
      WHERE organization_id = ${ctx.organizationId} AND employee_id = ${effectiveImportEmployeeId}
        AND file_fingerprint = ${fileFingerprint} AND context_fingerprint = ${contextFingerprint}
      ORDER BY created_at ASC LIMIT 1), true)
  `);

  // DCF / observations travel with the document: persisted in the same transaction, linked to this import.
  let annotationStatementCount = 0;
  for (const [annotationEmployeeId, items] of prepared.annotationsByEmployee) {
    for (const item of items) {
      annotationStatementCount += 1;
      labels.push(`annotation:${item.kind}:${item.date}`);
      queries.push((txn) => txn`
        INSERT INTO calendar_annotations (
          organization_id, employee_id, date, kind, body, start_time, end_time, completeness, origin, source_kind, import_id,
          created_by_user_id, updated_by_user_id
        ) VALUES (
          ${ctx.organizationId}, ${annotationEmployeeId}, ${item.date}, ${item.kind}, ${item.body}, ${item.startTime}, ${item.endTime},
          ${item.completeness}, 'IMPORT', ${prepared.sourceKind},
          (SELECT id FROM imports WHERE organization_id = ${ctx.organizationId} AND employee_id = ${effectiveImportEmployeeId}
            AND file_fingerprint = ${fileFingerprint} AND context_fingerprint = ${contextFingerprint} ORDER BY created_at ASC LIMIT 1),
          ${ctx.user.id}, ${ctx.user.id}
        )
        ON CONFLICT (organization_id, employee_id, date, kind, origin) DO UPDATE SET
          body = EXCLUDED.body,
          start_time = CASE WHEN calendar_annotations.completeness = 'HOURS_KNOWN' AND EXCLUDED.completeness = 'HOURS_UNKNOWN' THEN calendar_annotations.start_time ELSE EXCLUDED.start_time END,
          end_time = CASE WHEN calendar_annotations.completeness = 'HOURS_KNOWN' AND EXCLUDED.completeness = 'HOURS_UNKNOWN' THEN calendar_annotations.end_time ELSE EXCLUDED.end_time END,
          completeness = CASE WHEN calendar_annotations.completeness = 'HOURS_KNOWN' AND EXCLUDED.completeness = 'HOURS_UNKNOWN' THEN calendar_annotations.completeness ELSE EXCLUDED.completeness END,
          source_kind = EXCLUDED.source_kind, updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = NOW()
        RETURNING id
      `);
    }
  }
  const annotationOffset = queries.length - annotationStatementCount;
  void annotationOffset;

  for (const group of groupList) {
    const ids = scheduleIds.get(`${group.periodStart}:${group.areaId ?? 'global'}`);
    labels.push(`schedule-create:${group.periodStart}:${group.areaId ?? 'global'}`);
    queries.push((txn) => txn`
      INSERT INTO schedules (id, organization_id, area_id, period_start, period_end, created_by_user_id)
      VALUES (${ids.scheduleId}, ${ctx.organizationId}, ${group.areaId}, ${group.periodStart}, ${addDays(group.periodStart, 6)}, ${ctx.user.id})
      ON CONFLICT DO NOTHING
      RETURNING id
    `);
    labels.push(`schedule-draft:${group.periodStart}:${group.areaId ?? 'global'}`);
    if (ids.sourceVersionId) {
      queries.push((txn) => createNewDraftFromVersionTx(
        txn, ctx, ids.scheduleId, ids.sourceVersionId, ids.versionId, scope.type === 'AREA', scope.type === 'AREA' ? scope.areaId : null,
      ));
    } else queries.push((txn) => txn`
      WITH target_schedule AS MATERIALIZED (
        SELECT s.id, s.area_id
        FROM schedules s
        WHERE s.organization_id = ${ctx.organizationId}
          AND s.area_id IS NOT DISTINCT FROM ${group.areaId}
          AND s.period_start = ${group.periodStart}
        FOR UPDATE
      ), existing_draft AS MATERIALIZED (
        SELECT sv.id, sv.schedule_id, sv.version_number
        FROM schedule_versions sv
        JOIN target_schedule ts ON ts.id = sv.schedule_id
        WHERE sv.status = 'DRAFT'
        LIMIT 1
      ), created_draft AS (
        INSERT INTO schedule_versions (id, schedule_id, version_number, status, created_by_user_id)
        SELECT ${ids.versionId}, ts.id,
               COALESCE((SELECT MAX(version_number) FROM schedule_versions WHERE schedule_id = ts.id), 0) + 1,
               'DRAFT', ${ctx.user.id}
        FROM target_schedule ts
        WHERE NOT EXISTS (SELECT 1 FROM existing_draft)
        ON CONFLICT DO NOTHING
        RETURNING id, schedule_id, version_number
      )
      SELECT ts.id AS schedule_id,
        COALESCE(cd.id, ed.id) AS version_id,
             COALESCE(cd.version_number, ed.version_number) AS version_number,
             (cd.id IS NOT NULL) AS created
      FROM target_schedule ts
      LEFT JOIN existing_draft ed ON ed.schedule_id = ts.id
      LEFT JOIN created_draft cd ON cd.schedule_id = ts.id
    `);
  }

  // HISTORICAL rows: only genuinely new days become effective shifts (existing ones are already the truth).
  const historicalOffset = queries.length;
  for (const shift of historicalToWrite) {
    const id = UUID_RE.test(shift.id ?? '') ? shift.id : randomUUID();
    labels.push(`historical:${assignmentIdentity(shift)}`);
    queries.push((txn) => txn`
      INSERT INTO shifts (
        id, organization_id, employee_id, import_id, area_id, date,
        start_time, end_time, location, origin, shift_type, counts_as_work,
        semantic_fingerprint, layer, provenance, updated_at
      )
      SELECT ${id}, ${ctx.organizationId}, ${shift.employeeId},
             (SELECT id FROM imports WHERE organization_id = ${ctx.organizationId}
               AND employee_id = ${effectiveImportEmployeeId}
               AND file_fingerprint = ${fileFingerprint}
               AND context_fingerprint = ${contextFingerprint}
               ORDER BY created_at ASC LIMIT 1),
             ${shift.areaId}, ${shift.date}, ${shift.startTime || null}, ${shift.endTime || null}, ${shift.location}, 'IMP',
             ${shift.shiftType}, ${shift.countsAsWork},
             ${[shift.employeeKey, shift.date, shift.shiftType ?? '', shift.startTime, shift.endTime].join('\u001f')},
             'CHANGE', 'SYSTEM', NOW()
      ON CONFLICT (organization_id, employee_id, semantic_fingerprint)
      WHERE semantic_fingerprint IS NOT NULL
      DO UPDATE SET updated_at = NOW()
      RETURNING id
    `);
  }

  const deleteOffset = queries.length;
  for (const id of deleteIds) {
    labels.push(`delete:${id}`);
    queries.push((txn) => txn`
      DELETE FROM shifts
      WHERE id = ${id} AND organization_id = ${ctx.organizationId} AND date < ${dated.cutoff}
      RETURNING id
    `);
  }

  // Planning draft: replace changed future draft days, then insert the incoming content.
  const replaceByGroup = new Map();
  for (const day of replaceDays) {
    const sample = future.find((shift) => shift.employeeKey === day.employeeKey && shift.date === day.date);
    if (!sample) continue;
    const key = `${startOfSchedulingWeek(day.date, weekStart)}:${sample.areaId ?? 'global'}`;
    if (!replaceByGroup.has(key)) replaceByGroup.set(key, []);
    replaceByGroup.get(key).push({ employeeId: sample.employeeId, date: day.date });
  }
  for (const [key, days] of replaceByGroup) {
    const ids = scheduleIds.get(key);
    if (!ids) continue;
    for (const day of days) {
      labels.push(`plan-replace:${day.employeeId}:${day.date}`);
      queries.push((txn) => txn`
        DELETE FROM shift_assignments
        WHERE schedule_version_id = ${ids.versionId} AND employee_id = ${day.employeeId} AND date = ${day.date}
          AND EXISTS (SELECT 1 FROM schedule_versions sv WHERE sv.id = ${ids.versionId} AND sv.status = 'DRAFT')
        RETURNING id
      `);
    }
  }

  const futureOffset = queries.length;
  for (const group of groupList) {
    const ids = scheduleIds.get(`${group.periodStart}:${group.areaId ?? 'global'}`);
    for (const shift of group.shifts) {
      labels.push(`future:${assignmentIdentity(shift)}`);
      queries.push((txn) => txn`
        INSERT INTO shift_assignments (
          schedule_version_id, import_id, employee_id, date, start_time, end_time, location,
          shift_type, counts_as_work, updated_at
        )
        SELECT sv.id,
               (SELECT id FROM imports WHERE organization_id = ${ctx.organizationId}
                 AND employee_id = ${effectiveImportEmployeeId}
                 AND file_fingerprint = ${fileFingerprint}
                 AND context_fingerprint = ${contextFingerprint}
                 ORDER BY created_at ASC LIMIT 1),
               ${shift.employeeId}, ${shift.date}, ${shift.startTime}, ${shift.endTime}, ${shift.location},
               ${shift.shiftType}, ${shift.countsAsWork}, NOW()
        FROM schedule_versions sv
        JOIN schedules s ON s.id = sv.schedule_id
        WHERE sv.id = ${ids.versionId}
          AND s.organization_id = ${ctx.organizationId}
          AND sv.status = 'DRAFT'
        AND NOT EXISTS (
          SELECT 1 FROM shift_assignments existing
          WHERE existing.schedule_version_id = sv.id
            AND existing.employee_id = ${shift.employeeId}
            AND existing.date = ${shift.date}
            AND existing.start_time IS NOT DISTINCT FROM ${shift.startTime}
            AND existing.end_time IS NOT DISTINCT FROM ${shift.endTime}
            AND existing.shift_type IS NOT DISTINCT FROM ${shift.shiftType}
            AND existing.counts_as_work IS NOT DISTINCT FROM ${shift.countsAsWork}
            AND existing.location IS NOT DISTINCT FROM ${shift.location}
        )
        RETURNING id, schedule_version_id
      `);
    }
  }

  // Historical discrepancies remain proposals and never overwrite CURRENT.
  for (const shift of reviewRows) {
    labels.push(`review:${assignmentIdentity(shift)}`);
    queries.push((txn) => txn`
      INSERT INTO shifts (
        id, organization_id, employee_id, import_id, area_id, date, start_time, end_time, location, origin,
        shift_type, counts_as_work, layer, provenance, effective_state, plan_revision, updated_at
      )
      SELECT ${randomUUID()}, ${ctx.organizationId}, ${shift.employeeId},
             (SELECT id FROM imports WHERE organization_id = ${ctx.organizationId}
               AND employee_id = ${effectiveImportEmployeeId}
               AND file_fingerprint = ${fileFingerprint}
               AND context_fingerprint = ${contextFingerprint}
               ORDER BY created_at ASC LIMIT 1),
             ${shift.areaId}, ${shift.date}, ${shift.startTime || null}, ${shift.endTime || null}, ${shift.location}, 'IMP',
             ${shift.shiftType}, ${shift.countsAsWork}, 'CHANGE', 'SYSTEM', 'REQUIRES_REVIEW',
             1, NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM shifts r
        WHERE r.organization_id = ${ctx.organizationId} AND r.employee_id = ${shift.employeeId} AND r.date = ${shift.date}
          AND r.effective_state = 'REQUIRES_REVIEW' AND r.start_time IS NOT DISTINCT FROM ${shift.startTime || null}
          AND r.end_time IS NOT DISTINCT FROM ${shift.endTime || null} AND r.shift_type IS NOT DISTINCT FROM ${shift.shiftType}
      )
      RETURNING id
    `);
  }

  // Publication (granular, gated by SQL) + SPLIT remainder. Each week degrades to a draft by itself if its gate fails.
  const publishIndex = new Map();
  for (const group of groupList) {
    const key = `${group.periodStart}:${group.areaId ?? 'global'}`;
    const plan = autoPlans.get(key);
    if (!publishesWeek(plan)) continue;
    const ids = scheduleIds.get(key);
    labels.push(`publish:${key}`);
    publishIndex.set(key, queries.length);
    queries.push((txn) => publishImportedPairsTx(txn, ctx, { scheduleId: ids.scheduleId, versionId: ids.versionId, pairs: plan.publishPairs, importRef }));
    if (plan.mode !== WEEK_MODE.SPLIT) continue;
    labels.push(`split-draft:${key}`);
    queries.push((txn) => createNewDraftFromVersionTx(
      txn, ctx, ids.scheduleId, ids.versionId, ids.nextDraftId, scope.type === 'AREA', scope.type === 'AREA' ? scope.areaId : null,
    ));
    // Target of the retained pairs: the new draft N+1 when the publication succeeded, else the still-DRAFT original (gate failed).
    for (const day of replaceRetainedDays) {
      const sample = sampleOfDay(day);
      if (weekKeyOf(sample) !== key) continue;
      labels.push(`retained-replace:${sample.employeeId}:${day.date}`);
      queries.push((txn) => txn`
        DELETE FROM shift_assignments
        WHERE schedule_version_id = COALESCE(
                (SELECT id FROM schedule_versions WHERE id = ${ids.nextDraftId} AND status = 'DRAFT'),
                (SELECT id FROM schedule_versions WHERE id = ${ids.versionId} AND status = 'DRAFT'))
          AND employee_id = ${sample.employeeId} AND date = ${day.date}
        RETURNING id
      `);
    }
    for (const shift of futureRetained.filter((item) => weekKeyOf(item) === key)) {
      labels.push(`retained:${assignmentIdentity(shift)}`);
      queries.push((txn) => txn`
        INSERT INTO shift_assignments (
          schedule_version_id, import_id, employee_id, date, start_time, end_time, location,
          shift_type, counts_as_work, updated_at
        )
        SELECT sv.id,
               (SELECT id FROM imports WHERE organization_id = ${ctx.organizationId}
                 AND employee_id = ${effectiveImportEmployeeId} AND file_fingerprint = ${fileFingerprint}
                 AND context_fingerprint = ${contextFingerprint} ORDER BY created_at ASC LIMIT 1),
               ${shift.employeeId}, ${shift.date}, ${shift.startTime}, ${shift.endTime}, ${shift.location},
               ${shift.shiftType}, ${shift.countsAsWork}, NOW()
        FROM schedule_versions sv
        JOIN schedules s ON s.id = sv.schedule_id
        WHERE sv.id = COALESCE(
                (SELECT id FROM schedule_versions WHERE id = ${ids.nextDraftId} AND status = 'DRAFT'),
                (SELECT id FROM schedule_versions WHERE id = ${ids.versionId} AND status = 'DRAFT'))
          AND s.organization_id = ${ctx.organizationId}
          AND sv.status = 'DRAFT'
          AND NOT EXISTS (
            SELECT 1 FROM shift_assignments existing
            WHERE existing.schedule_version_id = sv.id AND existing.employee_id = ${shift.employeeId} AND existing.date = ${shift.date}
              AND existing.start_time IS NOT DISTINCT FROM ${shift.startTime} AND existing.end_time IS NOT DISTINCT FROM ${shift.endTime}
              AND existing.shift_type IS NOT DISTINCT FROM ${shift.shiftType} AND existing.counts_as_work IS NOT DISTINCT FROM ${shift.countsAsWork}
              AND existing.location IS NOT DISTINCT FROM ${shift.location}
          )
        RETURNING id, schedule_version_id
      `);
    }
  }

  labels.push('import-metadata');
  const metadataOffset = queries.length;
  queries.push((txn) => txn`
    UPDATE imports i
    SET employee_count = ${employeeIds.length},
        shift_count = ${normalized.length},
        import_decision = ${importDecisionToStore},
        plan_fingerprint = NULL,
        document_fingerprint = ${evaluation.documentFingerprint},
        document_class = ${storedDocumentClass(document.documentClass)},
        temporal_class = ${dated.classification},
        duplicate_kind = ${duplicateKind === 'DUPLICATE_FILE' ? null : duplicateKind},
        created_shift_count = (
          SELECT COUNT(*)::integer FROM shifts s WHERE s.import_id = i.id
        ) + (
          SELECT COUNT(*)::integer FROM shift_assignments sa WHERE sa.import_id = i.id
        ),
        existing_shift_count = GREATEST(0, ${normalized.length} - (
          SELECT COUNT(*)::integer FROM shifts s WHERE s.import_id = i.id
        ) - (
          SELECT COUNT(*)::integer FROM shift_assignments sa WHERE sa.import_id = i.id
        )),
        updated_at = NOW()
    WHERE i.organization_id = ${ctx.organizationId}
      AND i.employee_id = ${effectiveImportEmployeeId}
      AND i.file_fingerprint = ${fileFingerprint}
      AND i.context_fingerprint = ${contextFingerprint}
    RETURNING *
  `);

  let transactionResult;
  try {
    transactionResult = await sql.transaction((txn) => queries.map((query) => query(txn)));
  } catch (error) {
    throw error;
  }
  const importRow = transactionResult[0]?.[0];
  if (!importRow?.id) throw requestError(500, 'Import transaction did not return an import id');
  const slice = (offset, length) => transactionResult.slice(offset, offset + length);
  const historicalResults = slice(historicalOffset, historicalToWrite.length);
  const deletedCount = slice(deleteOffset, deleteIds.length).reduce((count, rows) => count + rows.length, 0);
  const futureResults = slice(futureOffset, futureToDraft.length);
  const assignmentCount = futureResults.reduce((count, rows) => count + rows.length, 0);
  const updatedImport = transactionResult[metadataOffset]?.[0];

  // --- publication outcome per week (a failed gate degrades that week to a draft; the import itself never fails) ---------
  const publicationResults = [];
  const retained = [];
  const reviewConflicts = [];
  let publishedShiftCount = 0;
  for (const [key, plan] of autoPlans) {
    const ids = scheduleIds.get(key);
    reviewConflicts.push(...plan.reviewPairs);
    if (plan.mode === WEEK_MODE.NONE) continue;
    if (!publishesWeek(plan)) {
      publicationResults.push({ periodStart: plan.periodStart, areaId: plan.areaId, status: 'RETAINED_DRAFT', versionId: null, draftVersionId: ids?.versionId ?? null, createdShiftCount: 0 });
      retained.push(...plan.retainPairs);
      continue;
    }
    const row = transactionResult[publishIndex.get(key)]?.[0];
    const published = Boolean(row) && !row.error_code && Boolean(row.published_at);
    if (published) {
      const created = Number(row.created_shift_count ?? 0);
      publishedShiftCount += created;
      publicationResults.push({
        periodStart: plan.periodStart, areaId: plan.areaId, status: plan.mode === WEEK_MODE.SPLIT ? 'SPLIT' : 'PUBLISHED',
        versionId: ids.versionId, draftVersionId: plan.mode === WEEK_MODE.SPLIT ? ids.nextDraftId : null, createdShiftCount: created,
      });
      retained.push(...plan.retainPairs);
    } else {
      publicationResults.push({
        periodStart: plan.periodStart, areaId: plan.areaId, status: 'RETAINED_DRAFT', versionId: null, draftVersionId: ids.versionId,
        createdShiftCount: 0, errorCode: row?.error_code ?? 'PUBLICATION_FAILED',
      });
      retained.push(
        ...plan.publishPairs.map((pair) => ({ ...pair, reason: 'PUBLICATION_VALIDATION_FAILED' })),
        ...plan.retainPairs,
      );
    }
  }
  const publishedWeeks = publicationResults.filter((item) => item.status === 'PUBLISHED' || item.status === 'SPLIT');
  if (prepared.autoPublish && publicationResults.length > 0) {
    // Informational metadata and side effects: never able to fail the already-committed import.
    try {
      await sql`
        UPDATE imports SET publication_summary = ${JSON.stringify({ publicationResults, retained, reviewConflicts })}::jsonb
        WHERE id = ${importRow.id} AND organization_id = ${ctx.organizationId}
      `;
    } catch (error) {
      console.error('[import] publication_summary write failed', { organizationId: ctx.organizationId, error: error instanceof Error ? error.message : 'unknown' });
    }
    for (const week of publishedWeeks) {
      await recordAuditEvent(sql, ctx, {
        eventType: 'schedule.auto_published_on_import', targetType: 'SCHEDULE', targetId: week.versionId,
        metadata: { importId: importRow.id, periodStart: week.periodStart, status: week.status, createdShiftCount: week.createdShiftCount },
      });
    }
    if (publishedWeeks.length > 0) {
      try { await createImportPublicationNotifications(sql, ctx, importRow.id); } catch (error) {
        console.error('[notifications] SHIFT_PUBLISHED generation failed', { organizationId: ctx.organizationId, error: error instanceof Error ? error.message : 'unknown' });
      }
    }
  }

  return {
    classification: dated.classification,
    cutoff: dated.cutoff,
    decision,
    sourceKind: prepared.sourceKind,
    importId: importRow.id,
    deduplicated: duplicateKind === 'DUPLICATE_FILE',
    duplicate: duplicateKind,
    sameFileDifferentDecision,
    document,
    historical: {
      submittedCount: historical.length,
      persistedCount: historicalResults.reduce((count, rows) => count + rows.length, 0),
      deletedCount,
      requiresReviewDays: evaluation.outcomes.filter((item) => item.retrospective && item.outcome === OUTCOME.REQUIRES_REVIEW).length,
    },
    future: {
      submittedCount: future.length,
      createdAssignmentCount: assignmentCount,
      existingAssignmentCount: Math.max(0, future.length - assignmentCount),
      affectedWeekCount: weeks.size,
      // Weeks that still hold a draft: every week except those fully published (a SPLIT week keeps the draft N+1).
      draftWeekCount: Math.max(0, groupList.length - publicationResults.filter((item) => item.status === 'PUBLISHED').length),
      // Only `historical-and-auto-publish` publishes; every other decision keeps these keys at 0 (older clients).
      publishedWeekCount: publishedWeeks.length,
      publishedShiftCount,
      publicationResults,
      retained,
    },
    plan: {
      autoPublished: publishedWeeks.length > 0,
      changes: outcomeCounts(evaluation.summary),
      protectedConflicts: reviewConflicts.filter((item) => item.reason === 'APPROVED_VACATION_CONFLICT').length,
    },
    annotations: { submitted: annotationStatementCount },
    import: updatedImport ? mapImportRow(updatedImport) : { id: importRow.id },
    transactionQueryCount: labels.length,
  };
}
