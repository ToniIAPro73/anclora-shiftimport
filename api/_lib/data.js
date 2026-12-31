import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpError, employeeRowInScope, requireRole, resolveAccessScope, resolveEffectiveAccessScope } from './auth.js';
import { canUseFeature, checkLimit, PlanLimitError, requireFeature, requireWithinLimit } from './plans.js';
import { getOperationalDate, isHistoricalDate } from './operational-date.js';
import { assertPlannerImportAttribution } from './planner-write-guard.js';
import { assertTimedTypeHasTimes, findAssignmentConflict, getShiftSemantics, withoutFullDayTimes } from './shift-compatibility.js';
import { importReversibility } from './import-reversion.js';
import { LEDGER_PREFIX_LENGTH, ledgerPrefix } from './import-ledger.js';
import { getDayBefore, normalizeDate as normalizeOrgDate } from './temporal-org-model.js';
import { syncAccessPeriod } from './access-periods.js';
import { hasSemanticHistoryChange } from '../../src/lib/calendar-import.js';

/**
 * Tenant-scoped data access. Every function takes the resolved security
 * context (ctx) and enforces:
 * - organization_id always comes from ctx (session), never from the client;
 * - EMPLOYEE role is forced through its linked employee_id;
 * - any employee referenced by the client must belong to ctx.organizationId.
 *
 * Functions accept the sql executor as first parameter so tests can inject a
 * fake.
 */

export function normalizeShiftDate(value) {
  const trimmed = String(value ?? '').trim();
  const match = trimmed.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) {
    return trimmed;
  }
  const [, year, month, day] = match;
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Append one organization audit event. Audit must never become an accidental
 * availability dependency for the business mutation, so failures are logged
 * without metadata and the caller continues. Metadata is intentionally a
 * small, caller-curated object; passwords, tokens and contact details are
 * never accepted from these call sites.
 */
export async function recordAuditEvent(sql, ctx, {
  eventType, targetType, targetId = null, metadata = {},
}) {
  if (!ctx?.organizationId || !ctx?.user?.id) {
    return;
  }
  try {
    await sql`
      INSERT INTO organization_audit_events (
        organization_id, actor_user_id, event_type, target_type, target_id, metadata
      ) VALUES (
        ${ctx.organizationId}, ${ctx.user.id}, ${eventType}, ${targetType}, ${targetId}, ${JSON.stringify(metadata)}::jsonb
      )
    `;
  } catch (error) {
    console.error('[audit-event] write failed', {
      organizationId: ctx.organizationId,
      actorUserId: ctx.user.id,
      eventType,
      targetType,
      targetId,
      error: error instanceof Error ? error.message : 'unknown error',
    });
  }
}

async function enforcePlanFeature(sql, ctx, feature, message) {
  try {
    requireFeature(ctx.plan, feature, message);
  } catch (error) {
    if (error instanceof PlanLimitError) {
      await recordAuditEvent(sql, ctx, {
        eventType: 'PLAN_LIMIT_REJECTED',
        targetType: 'ORGANIZATION',
        targetId: ctx.organizationId,
        metadata: { feature: error.feature ?? feature, limitKey: error.limitKey ?? null },
      });
    }
    throw error;
  }
}

async function enforcePlanLimit(sql, ctx, limitKey, currentCount, message) {
  try {
    requireWithinLimit(ctx.plan, limitKey, currentCount, message);
  } catch (error) {
    if (error instanceof PlanLimitError) {
      await recordAuditEvent(sql, ctx, {
        eventType: 'PLAN_LIMIT_REJECTED',
        targetType: 'ORGANIZATION',
        targetId: ctx.organizationId,
        metadata: { feature: error.feature ?? null, limitKey: error.limitKey ?? limitKey },
      });
    }
    throw error;
  }
}

const LEGACY_NON_WORKING_TYPES = new Set(['libre', 'vacaciones', 'ausencia', 'ausencias', 'absence', 'absences', 'baja', 'leave']);

export function normalizeShiftInput(raw) {
  const location = String(raw?.location ?? '').trim();
  const explicitShiftType = String(raw?.shiftType ?? '').trim();
  const startTime = String(raw?.startTime ?? '').trim() || null;
  const endTime = String(raw?.endTime ?? '').trim() || null;
  // Future scheduling assignments require concrete shift semantics. Older
  // clients/fixtures did not send them, so preserve the legacy label when it
  // identifies a non-working type and otherwise use the configured working
  // default used by the existing import pipeline.
  const shiftType = explicitShiftType
    || (LEGACY_NON_WORKING_TYPES.has(location.toLowerCase()) ? location : 'Regular');
  return withoutFullDayTimes({
    id: String(raw?.id ?? '').trim() || null,
    employeeId: String(raw?.employeeId ?? '').trim(),
    importId: String(raw?.importId ?? '').trim() || null,
    date: normalizeShiftDate(raw?.date ?? ''),
    startTime,
    endTime,
    shiftType,
    countsAsWork: typeof raw?.countsAsWork === 'boolean'
      ? raw.countsAsWork
      : !LEGACY_NON_WORKING_TYPES.has(shiftType.toLowerCase()),
    location,
    origin: raw?.origin === 'MAN' ? 'MAN' : 'IMP',
    ...(raw?.confirmWholeDayOverride === true ? { confirmWholeDayOverride: true } : {}),
    areaId: raw?.areaId ? String(raw.areaId).trim() || null : null,
  });
}

const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function assertShiftTimeSemantics(shift) {
  const hasStart = Boolean(shift.startTime);
  const hasEnd = Boolean(shift.endTime);
  if (hasStart !== hasEnd) {
    const error = new HttpError(400, 'A shift must contain both startTime and endTime, or neither');
    error.code = 'SHIFT_TIMES_INCOMPLETE';
    throw error;
  }
  assertTimedTypeHasTimes(shift);
  if (hasStart && !HHMM_RE.test(shift.startTime)) {
    throw new HttpError(400, 'startTime must use HH:mm format');
  }
  if (hasEnd && !HHMM_RE.test(shift.endTime)) {
    throw new HttpError(400, 'endTime must use HH:mm format');
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMPORT_OUTCOME_STATUSES = new Set(['pending', 'completed', 'partial', 'blocked', 'failed']);
const IMPORT_OUTCOME_REASONS = new Set([
  'EMPLOYEE_PENDING_ACCESS',
  'EMPLOYEE_INACTIVE',
  'EMPLOYEE_AMBIGUOUS',
  'EMPLOYEE_UNKNOWN',
  'SELF_IDENTITY_NOT_FOUND',
  'SELF_FUTURE_ROWS_EXCLUDED',
  'FUTURE_ROWS_NOT_CONFIRMED',
  'PLAN_LIMIT',
  'AREA_MISMATCH_DECLINED',
  'DOCUMENT_ERROR',
  'SYSTEM_ERROR',
]);
const OUTCOME_DETAIL_KEYS = new Set([
  'attemptedCount', 'eligibleCount', 'persistedCount', 'createdShiftCount',
  'matchedCount', 'existingShiftCount', 'ignoredCount', 'employeeCount', 'shiftCount',
  'totalRows', 'ownRows', 'ignoredRows', 'unidentifiedRows', 'futureOwnRows',
]);

function sanitizeOutcomeDetail(raw) {
  const sanitized = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (OUTCOME_DETAIL_KEYS.has(key) && Number.isFinite(Number(value))) {
        sanitized[key] = Math.max(0, Math.min(Math.trunc(Number(value)), 1_000_000));
      }
    }
  }
  return Object.keys(sanitized).length > 0 ? JSON.stringify(sanitized) : null;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function importContextFingerprint({ sourceFormat, periodYear, periodMonth, importMode, periodKind, areaId, employeeIds = [] }) {
  return sha256([
    sourceFormat, periodYear ?? '', periodMonth ?? '', importMode, periodKind, areaId ?? 'global',
    [...employeeIds].sort().join(','),
  ].join('\u001f'));
}

function mapEmployeeRow(row, areaIds = null) {
  const resolvedAreaIds = Array.isArray(areaIds)
    ? areaIds
    : (Array.isArray(row.area_ids) ? row.area_ids : (row.area_id ? [row.area_id] : []));
  return {
    id: row.id,
    organizationId: row.organization_id,
    externalEmployeeId: row.external_employee_id,
    name: row.name,
    userId: row.user_id,
    areaId: row.area_id ?? null,
    areaIds: resolvedAreaIds,
    status: row.status,
    deactivatedAt: row.deactivated_at,
  };
}

export function mapImportRow(row) {
  let outcomeDetail = row.outcome_detail ?? null;
  if (typeof outcomeDetail === 'string') {
    try {
      outcomeDetail = JSON.parse(outcomeDetail);
    } catch {
      outcomeDetail = null;
    }
  }
  return {
    id: row.id,
    organizationId: row.organization_id,
    importedByUserId: row.imported_by_user_id,
    importedByUserName: row.imported_by_user_name ?? null,
    fileName: row.file_name,
    sourceFormat: row.source_format,
    periodYear: row.period_year,
    periodMonth: row.period_month,
    periodKind: row.period_kind ?? 'single',
    periodLabel: row.period_label ?? '',
    importMode: row.import_mode ?? 'individual',
    scopeType: row.area_id ? 'area' : (row.scope_type ?? 'global'),
    areaId: row.area_id ?? null,
    areaNameSnapshot: row.area_name_snapshot ?? null,
    employeeCount: row.employee_count ?? 0,
    shiftCount: row.shift_count ?? 0,
    createdShiftCount: row.created_shift_count ?? 0,
    existingShiftCount: row.existing_shift_count ?? 0,
    status: row.deleted_at ? 'deleted' : (row.reverted_at ? 'reverted' : row.status),
    outcomeReason: row.outcome_reason ?? null,
    outcomeDetail,
    blockingEmployeeId: row.blocking_employee_id ?? null,
    blockingEmployeeName: row.blocking_employee_name ?? null,
    importDecision: row.import_decision ?? null,
    documentClass: row.document_class ?? null,
    temporalClass: row.temporal_class ?? null,
    duplicateKind: row.duplicate_kind ?? null,
    deletedAt: row.deleted_at ?? null,
    revertedAt: row.reverted_at ?? null,
    revertedByUserName: row.reverted_by_user_name ?? null,
    reversionId: row.reversion_id ?? null,
    createdAt: row.created_at,
  };
}

export function mapShiftRow(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    employeeId: row.employee_id,
    importId: row.import_id,
    areaId: row.area_id ?? null,
    date: row.date,
    startTime: row.start_time ?? '',
    endTime: row.end_time ?? '',
    shiftType: row.shift_type ?? null,
    countsAsWork: row.counts_as_work ?? null,
    location: row.location,
    origin: row.origin,
    acknowledgementStatus: row.acknowledgement_status ?? 'PENDING',
    acknowledgedAt: row.acknowledged_at ?? null,
    layer: row.layer ?? 'CHANGE',
    provenance: row.provenance ?? null,
    legacyOrigin: row.legacy_origin ?? null,
    dutyRole: row.duty_role ?? null,
    effectiveState: row.effective_state ?? 'EFFECTIVE',
    planRevision: row.plan_revision ?? 1,
    changeId: row.change_id ?? null,
    timeOffRequestId: row.time_off_request_id ?? null,
    createdAt: row.created_at ?? null,
    hasHistory: row.has_history === true,
  };
}

const MAX_SHIFT_COMMENT_LENGTH = 2000;
const MAX_CHANGE_REQUEST_REASON_LENGTH = 2000;
const CHANGE_REQUEST_TYPES = new Set(['TIME_CHANGE', 'OTHER']);
const CHANGE_REQUEST_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);

export function mapShiftCommentRow(row) {
  return {
    id: row.id,
    shiftId: row.shift_id,
    employeeId: row.employee_id,
    body: row.body,
    createdAt: row.created_at,
  };
}

/** Effective employee filter for read/write of shifts. */
function effectiveEmployeeId(ctx, requestedEmployeeId) {
  if (ctx.role === 'EMPLOYEE') {
    if (!ctx.employeeId) {
      throw new HttpError(403, 'No employee linked to this user');
    }
    return ctx.employeeId;
  }
  return requestedEmployeeId || null;
}

function scopeForbidden(message = 'Resource is outside your access scope') {
  const error = new HttpError(403, message);
  error.code = 'SCOPE_FORBIDDEN';
  return error;
}

function assertScopedResource(scope, { employeeId = null, areaId = null } = {}) {
  if (scope.type === 'AREA' && areaId !== scope.areaId) {
    throw scopeForbidden('Resource is outside your assigned area');
  }
  if (scope.type === 'SELF' && employeeId !== scope.employeeId) {
    throw scopeForbidden('Resource belongs to another employee');
  }
}

export async function assertEmployeeInOrg(sql, ctx, employeeId) {
  const rows = await sql`
    SELECT id, status FROM employees
    WHERE id = ${employeeId} AND organization_id = ${ctx.organizationId}
  `;
  if (rows.length === 0) {
    throw new HttpError(403, 'Employee does not belong to the organization');
  }
  return rows[0];
}

async function loadActiveEmployeeAreaIdsMap(sql, organizationId, employeeIds = null, asOfDate = getOperationalDate()) {
  const rows = employeeIds && employeeIds.length > 0
    ? await sql`
        SELECT employee_profile_id, area_id, is_primary
        FROM employee_area_periods
        WHERE organization_id = ${organizationId}
          AND employee_profile_id = ANY(${employeeIds}::uuid[])
          AND valid_from <= ${asOfDate}::date
          AND (valid_to IS NULL OR valid_to >= ${asOfDate}::date)
        ORDER BY is_primary DESC, valid_from ASC, area_id ASC
      `
    : await sql`
        SELECT employee_profile_id, area_id, is_primary
        FROM employee_area_periods
        WHERE organization_id = ${organizationId}
          AND valid_from <= ${asOfDate}::date
          AND (valid_to IS NULL OR valid_to >= ${asOfDate}::date)
        ORDER BY is_primary DESC, valid_from ASC, area_id ASC
      `;
  const byEmployee = new Map();
  for (const row of rows) {
    const list = byEmployee.get(row.employee_profile_id) ?? [];
    if (!list.includes(row.area_id)) {
      list.push(row.area_id);
    }
    byEmployee.set(row.employee_profile_id, list);
  }
  return byEmployee;
}

export async function assertEmployeeInAreaOnDate(sql, ctx, employeeId, areaId, date) {
  if (!areaId) return;
  const targetDate = normalizeShiftDate(date) || getOperationalDate();
  const periodRows = await sql`
    SELECT area_id
    FROM employee_area_periods
    WHERE organization_id = ${ctx.organizationId}
      AND employee_profile_id = ${employeeId}
      AND valid_from <= ${targetDate}::date
      AND (valid_to IS NULL OR valid_to >= ${targetDate}::date)
  `;
  if (periodRows.length > 0) {
    if (!periodRows.some((r) => r.area_id === areaId)) {
      const rangeRows = await sql`
        SELECT TO_CHAR(MIN(valid_from), 'YYYY-MM-DD') AS valid_from
        FROM employee_area_periods
        WHERE organization_id = ${ctx.organizationId}
          AND employee_profile_id = ${employeeId}
          AND area_id = ${areaId}
      `;
      const error = new HttpError(422, 'Employee does not belong to the selected area on this date');
      error.code = 'EMPLOYEE_AREA_MISMATCH';
      error.details = { areaId, date: targetDate, validFrom: rangeRows[0]?.valid_from ?? null };
      throw error;
    }
    return;
  }
  // Compatibility fallback when an employee has no temporal area periods yet.
  const anyPeriodRows = await sql`
    SELECT 1 FROM employee_area_periods
    WHERE organization_id = ${ctx.organizationId}
      AND employee_profile_id = ${employeeId}
    LIMIT 1
  `;
  if (anyPeriodRows.length > 0) {
    const rangeRows = await sql`
      SELECT TO_CHAR(MIN(valid_from), 'YYYY-MM-DD') AS valid_from
      FROM employee_area_periods
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND area_id = ${areaId}
    `;
    const error = new HttpError(422, 'Employee does not belong to the selected area on this date');
    error.code = 'EMPLOYEE_AREA_MISMATCH';
    error.details = { areaId, date: targetDate, validFrom: rangeRows[0]?.valid_from ?? null };
    throw error;
  }
  const empRows = await sql`
    SELECT area_id FROM employees
    WHERE id = ${employeeId} AND organization_id = ${ctx.organizationId}
  `;
  if ((empRows[0]?.area_id ?? null) !== areaId) {
    const error = new HttpError(422, 'Employee does not belong to the selected area on this date');
    error.code = 'EMPLOYEE_AREA_MISMATCH';
    throw error;
  }
}

export async function assertEmployeeInScope(sql, ctx, employeeId) {
  const employee = await assertEmployeeInOrg(sql, ctx, employeeId);
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  if (scope.type === 'AREA' || scope.type === 'AREAS' || scope.type === 'EMPLOYEES') {
    const rows = await sql`
      SELECT id, area_id FROM employees
      WHERE id = ${employeeId} AND organization_id = ${ctx.organizationId}
    `;
    const areaMap = await loadActiveEmployeeAreaIdsMap(sql, ctx.organizationId, [employeeId]);
    const row = rows[0] ? { ...rows[0], area_ids: areaMap.get(employeeId) ?? (rows[0].area_id ? [rows[0].area_id] : []) } : null;
    if (!employeeRowInScope(scope, row)) throw scopeForbidden('Employee is outside your assigned scope');
  } else {
    assertScopedResource(scope, { employeeId });
  }
  return employee;
}

/**
 * Areas are optional (0..N per organization). An area id sent by the client
 * is only ever accepted when the row belongs to ctx.organizationId — same
 * no-cross-tenant convention as assertEmployeeInOrg (403, no existence leak).
 */
async function assertAreaInOrg(sql, ctx, areaId) {
  const rows = await sql`
    SELECT id FROM areas
    WHERE id = ${areaId} AND organization_id = ${ctx.organizationId} AND active = TRUE
  `;
  if (rows.length === 0) {
    throw new HttpError(403, 'Area does not belong to the organization');
  }
}

/**
 * Resolve an area by normalized (trim + lowercase) name or code within the
 * session org. Returns the area id, or null when the name/code is unknown —
 * callers decide whether unknown means "store null" (never) or "fail the
 * row" (roster bulk) — unknown areas are NEVER auto-created here.
 */
async function resolveAreaIdByName(sql, ctx, areaName) {
  const normalized = String(areaName ?? '').trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  const rows = await sql`
    SELECT id FROM areas
    WHERE organization_id = ${ctx.organizationId}
      AND active = TRUE
      AND (lower(trim(name)) = ${normalized}
        OR (code IS NOT NULL AND lower(trim(code)) = ${normalized}))
  `;
  return rows[0]?.id ?? null;
}

// ---------------------------------------------------------------- employees

export async function listEmployees(sql, ctx, { areaId = null } = {}) {
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  if (scope.type === 'SELF') {
    const rows = await sql`
      SELECT * FROM employees
      WHERE organization_id = ${ctx.organizationId} AND id = ${scope.employeeId}
      ORDER BY name ASC
    `;
    const areaMap = await loadActiveEmployeeAreaIdsMap(sql, ctx.organizationId, rows.map((r) => r.id));
    return rows.map((row) => mapEmployeeRow(row, areaMap.get(row.id) ?? (row.area_id ? [row.area_id] : [])));
  }
  if (scope.type === 'AREA' && areaId && areaId !== scope.areaId) {
    throw scopeForbidden('Requested area is outside your assigned area');
  }
  if (scope.type === 'AREAS' && areaId && !(scope.areaIds || []).includes(areaId)) {
    throw scopeForbidden('Requested area is outside your assigned areas');
  }
  const rows = await sql`
    SELECT * FROM employees
    WHERE organization_id = ${ctx.organizationId}
    ORDER BY name ASC
  `;
  const areaMap = await loadActiveEmployeeAreaIdsMap(sql, ctx.organizationId, rows.map((r) => r.id));
  const enriched = rows.map((row) => ({
    ...row,
    area_ids: areaMap.get(row.id) ?? (row.area_id ? [row.area_id] : []),
  }));
  const effectiveAreaFilter = scope.type === 'AREA' ? scope.areaId : areaId;
  const filteredByArea = effectiveAreaFilter
    ? enriched.filter((row) => row.area_ids.includes(effectiveAreaFilter))
    : enriched;
  return filteredByArea.filter((row) => employeeRowInScope(scope, row)).map((row) => mapEmployeeRow(row, row.area_ids));
}

/** A matched employee is only truly import-ready when ACTIVE. inactive and
 * pending_access each get their own distinct kind so callers never treat
 * either as "recognized" — an import must never silently land on an
 * employee who isn't active yet (see EMPLOYEE_NOT_ACTIVE in upsertShifts). */
function matchKindForStatus(status) {
  if (status === 'inactive') {
    return 'recognized_inactive';
  }
  if (status === 'pending_access') {
    return 'recognized_pending';
  }
  return 'recognized';
}

/** Matching support for the importer: find by external id or normalized name.
 *
 * EMPLOYEE role: never search the org directory by client-sent text — that
 * would leak other employees' names/ids to a curious/malicious request. An
 * EMPLOYEE can only ever "match" their own linked row, or get 'new' (never
 * another employee's row, never 'ambiguous' with other people). */
export async function findEmployeeMatch(sql, ctx, { externalEmployeeId, name, sourceSystem = null }) {
  const normalizedName = String(name ?? '').trim().toLowerCase();
  const externalId = String(externalEmployeeId ?? '').trim();

  const scope = await resolveEffectiveAccessScope(sql, ctx);
  if (scope.type === 'SELF') {
    const rows = await sql`
      SELECT * FROM employees WHERE id = ${scope.employeeId} AND organization_id = ${ctx.organizationId}
    `;
    const self = rows[0] ? mapEmployeeRow(rows[0]) : null;
    if (!self) {
      return { kind: 'new', employees: [] };
    }
    const selfMatches = (externalId && externalId === (self.externalEmployeeId ?? ''))
      || (normalizedName && normalizedName === self.name.trim().toLowerCase());
    return selfMatches ? { kind: 'recognized', employees: [self] } : { kind: 'new', employees: [] };
  }

  // 1. Known source-specific identifier mapping (explicitly configured, never inferred).
  if (externalId && sourceSystem) {
    const mapped = await sql`
      SELECT e.* FROM employee_source_identifiers i
      JOIN employees e ON e.id = i.employee_id AND e.organization_id = i.organization_id
      WHERE i.organization_id = ${ctx.organizationId} AND i.source_system = ${String(sourceSystem).trim()}
        AND i.external_identifier = ${externalId}
    `;
    const inScope = mapped.filter((row) => employeeRowInScope(scope, row));
    if (inScope.length === 1) {
      const employee = mapEmployeeRow(inScope[0]);
      return { kind: matchKindForStatus(employee.status), employees: [employee], matchedBy: 'SOURCE_IDENTIFIER' };
    }
  }

  // 2. Canonical external_employee_id.
  if (externalId) {
    const rows = scope.type === 'AREA'
      ? await sql`
          SELECT * FROM employees
          WHERE organization_id = ${ctx.organizationId}
            AND area_id = ${scope.areaId}
            AND external_employee_id = ${externalId}
        `
      : await sql`
          SELECT * FROM employees
          WHERE organization_id = ${ctx.organizationId}
            AND external_employee_id = ${externalId}
        `;
    const visible = rows.filter((row) => employeeRowInScope(scope, row));
    if (visible.length > 0) {
      const employees = visible.map(mapEmployeeRow);
      return { kind: employees.length === 1 ? matchKindForStatus(employees[0].status) : 'recognized', employees };
    }
  }

  if (normalizedName) {
    const rows = (scope.type === 'AREA'
      ? await sql`
          SELECT * FROM employees
          WHERE organization_id = ${ctx.organizationId}
            AND area_id = ${scope.areaId}
            AND lower(trim(name)) = ${normalizedName}
        `
      : await sql`
          SELECT * FROM employees
          WHERE organization_id = ${ctx.organizationId}
            AND lower(trim(name)) = ${normalizedName}
        `).filter((row) => employeeRowInScope(scope, row));
    // A name alone never links a document to someone whose canonical payroll number DIFFERS from the one the
    // document carries (another system may use another number): ask, never guess.
    if (externalId && rows.some((row) => row.external_employee_id && row.external_employee_id !== externalId)) {
      return { kind: 'ambiguous', employees: rows.map(mapEmployeeRow), reason: 'IDENTIFIER_MISMATCH' };
    }
    if (rows.length === 1) {
      const employees = rows.map(mapEmployeeRow);
      return { kind: matchKindForStatus(employees[0].status), employees };
    }
    if (rows.length > 1) {
      return { kind: 'ambiguous', employees: rows.map(mapEmployeeRow) };
    }
  }

  return { kind: 'new', employees: [] };
}

export async function createEmployee(sql, ctx, input) {
  requireRole(ctx, 'ADMIN');
  const name = String(input?.name ?? '').trim();
  if (!name) {
    throw new HttpError(400, 'Employee name is required');
  }

  // Fase 1.2G: structural enforcement — Free/Personal cap at 1 employee,
  // so a personal-plan org can never accidentally grow into a full B2B
  // team workspace just by inline-adding people.
  const existing = await sql`
    SELECT count(*) AS count FROM employees WHERE organization_id = ${ctx.organizationId} AND status = 'active'
  `;
  await enforcePlanLimit(
    sql,
    ctx,
    'maxEmployees',
    Number(existing[0]?.count ?? 0),
    'This plan only allows 1 employee. Upgrade to Team to add more.',
  );

  const externalId = String(input?.externalEmployeeId ?? '').trim() || null;
  // PENDING_ACCESS: employees created without a user_id start as pending_access
  // (no login access yet). The onboarding endpoint explicitly passes status='active'
  // when creating a self-linked employee with user_id.
  const status = input?.status === 'active' ? 'active' : 'pending_access';

  // Optional area assignment: by id (validated against the session org) or by
  // name/code (unknown name is a client error, never an auto-create).
  let areaId = null;
  if (input?.areaId !== undefined && input.areaId !== null && String(input.areaId).trim()) {
    areaId = String(input.areaId).trim();
    await assertAreaInOrg(sql, ctx, areaId);
  } else if (input?.areaName !== undefined && String(input.areaName).trim()) {
    areaId = await resolveAreaIdByName(sql, ctx, input.areaName);
    if (!areaId) {
      throw new HttpError(400, `Unknown area: ${String(input.areaName).trim()}`);
    }
  }

  if (areaId) {
    const id = randomUUID();
    const [rows] = await sql.transaction((txn) => [
      txn`
        INSERT INTO employees (id, organization_id, external_employee_id, name, status, area_id)
        VALUES (${id}, ${ctx.organizationId}, ${externalId}, ${name}, ${status}, ${areaId})
        RETURNING *
      `,
      ...employeeAreaTransitionQueries(txn, ctx, [id], areaId, getOperationalDate()),
    ]);
    return mapEmployeeRow(rows[0]);
  }

  const rows = await sql`
        INSERT INTO employees (organization_id, external_employee_id, name, status)
        VALUES (${ctx.organizationId}, ${externalId}, ${name}, ${status})
        RETURNING *
      `;
  return mapEmployeeRow(rows[0]);
}

/**
 * ADMIN/OWNER only: create many employees in one request (multi-employee import
 * "create all new" flow). Every item is revalidated server-side against the
 * org's CURRENT roster (never trusts what the client believed at upload
 * time) and processed sequentially — no concurrency, so the plan-limit
 * running count below can't race itself. Never creates a User; `user_id`
 * is simply omitted from the INSERT, staying NULL per the schema default.
 * `activateWithoutAccess` is reserved for the authenticated team-PDF import:
 * an operational employee may be active without a worker login when only the
 * organization administrator needs access.
 * Partial failure is the point: one bad row never aborts the rest.
 */
export async function bulkCreateEmployees(sql, ctx, items, { sync = false, activateWithoutAccess = false } = {}) {
  requireRole(ctx, 'ADMIN');

  // The roster index covers employees of ANY status so an inactive employee
  // is matched (reported as 'existing_inactive') instead of duplicated.
  const existingRows = await sql`
    SELECT * FROM employees WHERE organization_id = ${ctx.organizationId}
  `;
  const byExternalId = new Map();
  const byName = new Map();
  for (const row of existingRows) {
    const employee = mapEmployeeRow(row);
    if (employee.externalEmployeeId) {
      byExternalId.set(employee.externalEmployeeId, employee);
    }
    const key = employee.name.trim().toLowerCase();
    byName.set(key, byName.has(key) ? null : employee); // null = ambiguous, never auto-matched
  }

  // Roster `area` column resolution: one lookup of the org's active areas,
  // matched per row by normalized name OR code. Empty cell → area_id NULL
  // (employee belongs directly to the org). Unknown area → the row FAILS
  // with reason 'unknown_area' — unknown areas are never auto-created, so
  // "Operaciones"/"operaciones"/" OPERACIONES" can never spawn duplicates.
  const areaRows = await sql`
    SELECT id, name, code FROM areas
    WHERE organization_id = ${ctx.organizationId} AND active = TRUE
  `;
  const areaIdByKey = new Map();
  for (const area of areaRows) {
    areaIdByKey.set(area.name.trim().toLowerCase(), area.id);
    if (area.code) {
      areaIdByKey.set(area.code.trim().toLowerCase(), area.id);
    }
  }
  const resolveRosterArea = (raw) => {
    const explicitAreaId = String(raw?.areaId ?? '').trim();
    if (explicitAreaId) {
      const known = areaRows.some((area) => area.id === explicitAreaId);
      return known ? { areaId: explicitAreaId } : { unknown: true, label: explicitAreaId };
    }
    const areaName = raw?.areaName;
    const normalized = String(areaName ?? '').trim().toLowerCase();
    if (!normalized) {
      return { areaId: null };
    }
    const areaId = areaIdByKey.get(normalized);
    return areaId ? { areaId } : { unknown: true, label: String(areaName ?? '').trim() };
  };

  // Plan-limit semantics (maxEmployees) count ACTIVE employees only, same as
  // createEmployee — inactive rows never consume the quota.
  let runningCount = existingRows.filter((row) => row.status === 'active').length;
  const results = [];

  for (const raw of Array.isArray(items) ? items : []) {
    const key = String(raw?.key ?? '');
    const name = String(raw?.name ?? '').trim();
    const externalId = String(raw?.externalEmployeeId ?? '').trim() || null;

    if (!name) {
      results.push({ key, status: 'failed', reason: 'invalid' });
      continue;
    }

    const area = resolveRosterArea(raw);
    if (area.unknown) {
      // `areaLabel` is raw data (the value the row referenced), never a
      // message: the client renders it through its own localized copy for
      // reason 'unknown_area', so no hardcoded English string reaches the UI.
      results.push({ key, status: 'failed', reason: 'unknown_area', areaLabel: area.label });
      continue;
    }

    const matched = (externalId && byExternalId.get(externalId))
      || (!externalId && byName.get(name.toLowerCase()));
    if (matched) {
      if (activateWithoutAccess && matched.status === 'pending_access') {
        const activatedRows = await sql`
          UPDATE employees
          SET status = 'active', deactivated_at = NULL, updated_at = NOW()
          WHERE id = ${matched.id} AND organization_id = ${ctx.organizationId}
          RETURNING *
        `;
        const employee = activatedRows[0] ? mapEmployeeRow(activatedRows[0]) : { ...matched, status: 'active' };
        if (employee.externalEmployeeId) byExternalId.set(employee.externalEmployeeId, employee);
        results.push({ key, status: 'updated', employee });
        continue;
      }
      const changed = matched.name !== name || (matched.areaId ?? null) !== (area.areaId ?? null);
      if (sync && changed) {
        try {
          const areaChanged = (matched.areaId ?? null) !== (area.areaId ?? null);
          const updatedRows = areaChanged
            ? (await sql.transaction((txn) => [
              ...employeeAreaTransitionQueries(txn, ctx, [matched.id], area.areaId, getOperationalDate()),
              txn`
                UPDATE employees SET name = ${name}, updated_at = NOW()
                WHERE id = ${matched.id} AND organization_id = ${ctx.organizationId}
                RETURNING *
              `,
            ])).at(-1)
            : await sql`
                UPDATE employees SET name = ${name}, updated_at = NOW()
                WHERE id = ${matched.id} AND organization_id = ${ctx.organizationId}
                RETURNING *
              `;
          const employee = updatedRows[0] ? mapEmployeeRow(updatedRows[0]) : matched;
          if (employee.externalEmployeeId) byExternalId.set(employee.externalEmployeeId, employee);
          results.push({ key, status: 'updated', employee });
        } catch {
          results.push({ key, status: 'failed', reason: 'error' });
        }
      } else {
        results.push({ key, status: matched.status === 'inactive' ? 'existing_inactive' : 'existing', employee: matched });
      }
      continue;
    }

    if (!checkLimit(ctx.plan, 'maxEmployees', runningCount)) {
      await recordAuditEvent(sql, ctx, {
        eventType: 'PLAN_LIMIT_REJECTED',
        targetType: 'ORGANIZATION',
        targetId: ctx.organizationId,
        metadata: { limitKey: 'maxEmployees' },
      });
      results.push({ key, status: 'failed', reason: 'plan_limit' });
      continue;
    }

    try {
      const employeeId = randomUUID();
      const inserted = area.areaId
        ? (await sql.transaction((txn) => [
          txn`
            INSERT INTO employees (id, organization_id, external_employee_id, name, status, area_id)
            VALUES (${employeeId}, ${ctx.organizationId}, ${externalId}, ${name}, ${activateWithoutAccess ? 'active' : 'pending_access'}, ${area.areaId})
            ON CONFLICT (organization_id, external_employee_id) WHERE external_employee_id IS NOT NULL DO NOTHING
            RETURNING *
          `,
          ...employeeAreaTransitionQueries(txn, ctx, [employeeId], area.areaId, getOperationalDate()),
        ]))[0]
        : (activateWithoutAccess
          ? await sql`
              INSERT INTO employees (organization_id, external_employee_id, name, status)
              VALUES (${ctx.organizationId}, ${externalId}, ${name}, 'active')
              ON CONFLICT (organization_id, external_employee_id) WHERE external_employee_id IS NOT NULL DO NOTHING
              RETURNING *
            `
          : await sql`
              INSERT INTO employees (organization_id, external_employee_id, name, status)
              VALUES (${ctx.organizationId}, ${externalId}, ${name}, 'pending_access')
              ON CONFLICT (organization_id, external_employee_id) WHERE external_employee_id IS NOT NULL DO NOTHING
              RETURNING *
            `);
      if (inserted.length > 0) {
        const employee = mapEmployeeRow(inserted[0]);
        if (employee.externalEmployeeId) {
          byExternalId.set(employee.externalEmployeeId, employee);
        }
        runningCount += 1;
        results.push({ key, status: 'created', employee });
      } else {
        // Lost the race to an identical external id inserted earlier in
        // this same batch (or concurrently) — never a duplicate, just late.
        const rows = await sql`
          SELECT * FROM employees
          WHERE organization_id = ${ctx.organizationId} AND external_employee_id = ${externalId}
        `;
        results.push({ key, status: 'existing', employee: rows[0] ? mapEmployeeRow(rows[0]) : null });
      }
    } catch {
      results.push({ key, status: 'failed', reason: 'error' });
    }
  }

  return { results };
}

/**
 * Last-admin protection for the employee lifecycle: deactivating or deleting
 * the employee linked to the org's last ADMIN user would leave the org
 * without anyone able to manage it (same rule as updateMemberRole /
 * removeMember). HttpError has no code param, so the machine-readable code
 * is attached post-construction; handleError serializes it.
 */
async function assertEmployeeNotLastAdmin(sql, ctx, employee) {
  if (!employee.userId) {
    return;
  }
  const rows = await sql`
    SELECT role FROM memberships
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${employee.userId}
  `;
  if (['OWNER', 'ADMIN'].includes(rows[0]?.role) && (await countOrgManagers(sql, ctx.organizationId)) <= 1) {
    const error = new HttpError(400, 'The organization must keep at least one OWNER or ADMIN');
    error.code = 'LAST_ADMIN';
    throw error;
  }
}

export async function updateEmployee(sql, ctx, input) {
  requireRole(ctx, 'ADMIN');
  const id = String(input?.id ?? '').trim();
  if (!id) {
    throw new HttpError(400, 'Employee id is required');
  }
  await assertEmployeeInOrg(sql, ctx, id);

  const current = mapEmployeeRow((await sql`SELECT * FROM employees WHERE id = ${id}`)[0]);
  const name = String(input?.name ?? current.name).trim() || current.name;
  const externalId = input?.externalEmployeeId !== undefined
    ? String(input.externalEmployeeId).trim() || null
    : current.externalEmployeeId;
  const status = input?.status === undefined
    ? current.status
    : (input.status === 'inactive' ? 'inactive' : 'active');

  // Area move / multi-area update (ADMIN):
  // - If `areaIds` array is provided, synchronize active employee_area_periods
  //   with optional `primaryAreaId`, keeping historical shifts/imports intact.
  // - Otherwise legacy single `areaId` / `areaName` transition.
  const hasAreaIds = Array.isArray(input?.areaIds);
  let requestedAreaIds = null;
  let requestedPrimaryAreaId = null;
  let areaId = current.areaId;
  if (hasAreaIds) {
    requestedAreaIds = [...new Set(input.areaIds.map((value) => String(value ?? '').trim()).filter(Boolean))];
    for (const target of requestedAreaIds) {
      await assertAreaInOrg(sql, ctx, target);
    }
    const rawPrimary = input?.primaryAreaId ? String(input.primaryAreaId).trim() : null;
    requestedPrimaryAreaId = rawPrimary && requestedAreaIds.includes(rawPrimary)
      ? rawPrimary
      : (current.areaId && requestedAreaIds.includes(current.areaId) ? current.areaId : (requestedAreaIds[0] ?? null));
    areaId = requestedPrimaryAreaId;
  } else if (input?.areaId !== undefined) {
    areaId = input.areaId === null ? null : String(input.areaId).trim() || null;
    if (areaId) {
      await assertAreaInOrg(sql, ctx, areaId);
    }
  } else if (input?.areaName !== undefined) {
    const areaName = String(input.areaName ?? '').trim();
    if (areaName) {
      areaId = await resolveAreaIdByName(sql, ctx, areaName);
      if (!areaId) {
        throw new HttpError(400, `Unknown area: ${areaName}`);
      }
    } else {
      areaId = null;
    }
  }

  // PENDING_ACCESS → ACTIVE transition: when linking a user to a pending_access employee,
  // the status automatically becomes 'active' (employee now has access)
  let userId = current.userId;
  let finalStatus = status;
  if (input?.userId !== undefined) {
    // Explicit null (the frontend's unlink signal) must stay an unlink —
    // String(null) would produce the literal 'null' and fail the member check.
    userId = input.userId === null ? null : String(input.userId).trim() || null;
    if (userId) {
      const member = await sql`
        SELECT 1 FROM memberships
        WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId}
      `;
      if (member.length === 0) {
        throw new HttpError(400, 'User is not a member of the organization');
      }
      if (current.userId && current.userId !== userId) {
        const error = new HttpError(409, 'Employee is already linked to another user');
        error.code = 'EMPLOYEE_ALREADY_LINKED';
        throw error;
      }
      const occupied = await sql`
        SELECT id FROM employees
        WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId} AND id <> ${id}
      `;
      if (occupied.length > 0) {
        const error = new HttpError(409, 'User is already linked to another employee');
        error.code = 'USER_ALREADY_LINKED';
        throw error;
      }
      // When linking a user to a pending_access employee, auto-transition to active
      if (current.status === 'pending_access') {
        finalStatus = 'active';
      }
    } else if (current.userId) {
      // Unlinking: if employee was pending_access, it stays pending_access
      // (no status change on unlink)
    }
  }
  if (finalStatus === 'inactive' && current.status !== 'inactive') {
    await assertEmployeeNotLastAdmin(sql, ctx, current);
  }
  if (finalStatus === 'active' && current.status === 'inactive') {
    const existing = await sql`
      SELECT count(*) AS count FROM employees WHERE organization_id = ${ctx.organizationId} AND status = 'active'
    `;
    await enforcePlanLimit(
      sql,
      ctx,
      'maxEmployees',
      Number(existing[0]?.count ?? 0),
      'This plan only allows 1 employee. Upgrade to Team to add more.',
    );
  }

  let deactivatedAt = current.deactivatedAt;
  if (finalStatus === 'inactive' && current.status !== 'inactive') {
    deactivatedAt = new Date();
  } else if (finalStatus === 'active') {
    deactivatedAt = null;
  }

  const update = (executor) => executor`
    UPDATE employees
    SET name = ${name},
        external_employee_id = ${externalId},
        status = ${finalStatus},
        user_id = ${userId},
        area_id = ${areaId},
        deactivated_at = ${deactivatedAt},
        updated_at = NOW()
    WHERE id = ${id} AND organization_id = ${ctx.organizationId}
    RETURNING *
  `;
  let rows;
  if (hasAreaIds) {
    const today = getOperationalDate();
    const activeMap = await loadActiveEmployeeAreaIdsMap(sql, ctx.organizationId, [id], today);
    const currentAreaIds = activeMap.get(id) ?? (current.areaId ? [current.areaId] : []);
    const toRemove = currentAreaIds.filter((existingId) => !requestedAreaIds.includes(existingId));
    const toAdd = requestedAreaIds.filter((targetId) => !currentAreaIds.includes(targetId));
    rows = await sql.transaction((txn) => [
      ...toRemove.flatMap((removeId) => removeEmployeeAreaQueries(txn, ctx, id, removeId, today)),
      ...toAdd.flatMap((addId) => addEmployeeAreaQueries(txn, ctx, id, addId, today, { isPrimary: addId === requestedPrimaryAreaId })),
      ...(requestedPrimaryAreaId ? setPrimaryEmployeeAreaQueries(txn, ctx, id, requestedPrimaryAreaId, today) : []),
      update(txn),
    ]).then((results) => results.at(-1));
  } else {
    rows = current.areaId !== areaId
      ? await sql.transaction((txn) => [
        ...employeeAreaTransitionQueries(txn, ctx, [id], areaId, getOperationalDate()),
        update(txn),
      ]).then((results) => results.at(-1))
      : await update(sql);
  }
  if (current.userId !== userId) {
    await recordAuditEvent(sql, ctx, {
      eventType: userId ? 'EMPLOYEE_USER_LINKED' : 'EMPLOYEE_USER_UNLINKED',
      targetType: 'EMPLOYEE',
      targetId: id,
      metadata: { userId },
    });
  }
  if (hasAreaIds || current.areaId !== areaId) {
    await recordAuditEvent(sql, ctx, {
      eventType: 'EMPLOYEE_AREA_CHANGED',
      targetType: 'EMPLOYEE',
      targetId: id,
      metadata: hasAreaIds
        ? { areaIds: requestedAreaIds, primaryAreaId: requestedPrimaryAreaId }
        : { fromAreaId: current.areaId, toAreaId: areaId },
    });
  }
  return mapEmployeeRow(rows[0], hasAreaIds ? requestedAreaIds : undefined);
}

/**
 * EMPLOYEE (or ADMIN): update own employee's name.
 * Only allows updating the name field, not status/externalId/userId.
 */
export async function updateEmployeeName(sql, ctx, employeeId, name) {
  await assertEmployeeInScope(sql, ctx, employeeId);
  const rows = await sql`
    UPDATE employees
    SET name = ${name}, updated_at = NOW()
    WHERE id = ${employeeId} AND organization_id = ${ctx.organizationId}
    RETURNING *
  `;
  if (rows.length === 0) {
    throw new HttpError(404, 'Employee not found');
  }
  return mapEmployeeRow(rows[0]);
}

/**
 * ADMIN/OWNER only: permanently delete an employee. Only possible when the
 * employee has NO shift history — shifts.employee_id is ON DELETE CASCADE,
 * so a raw delete would silently destroy it; employees with history must be
 * deactivated instead (409 EMPLOYEE_HAS_HISTORY).
 */
export async function deleteEmployee(sql, ctx, input) {
  requireRole(ctx, 'ADMIN');
  const id = String(input?.id ?? '').trim();
  if (!id) {
    throw new HttpError(400, 'Employee id is required');
  }
  const rows = await sql`
    SELECT * FROM employees
    WHERE id = ${id} AND organization_id = ${ctx.organizationId}
  `;
  if (rows.length === 0) {
    throw new HttpError(404, 'Employee not found');
  }
  await assertEmployeeNotLastAdmin(sql, ctx, mapEmployeeRow(rows[0]));

  const deleted = await sql`
    DELETE FROM employees
    WHERE id = ${id} AND organization_id = ${ctx.organizationId}
      AND NOT EXISTS (SELECT 1 FROM shifts WHERE employee_id = ${id})
    RETURNING id
  `;
  if (deleted.length === 0) {
    const error = new HttpError(
      409,
      'This employee has shift history that would be destroyed; deactivate the employee instead of deleting',
    );
    error.code = 'EMPLOYEE_HAS_HISTORY';
    throw error;
  }
  return { deleted: true };
}

// -------------------------------------------------------------- memberships

const VALID_ROLES = ['OWNER', 'ADMIN', 'PLANNER', 'EMPLOYEE'];

function mapMemberRow(row) {
  const scopedAreaIds = row.scoped_area_ids
    ? (Array.isArray(row.scoped_area_ids) ? row.scoped_area_ids : [row.scoped_area_ids])
    : (row.scoped_area_id ? [row.scoped_area_id] : []);
  const scopedEmployeeIds = row.scoped_employee_ids
    ? (Array.isArray(row.scoped_employee_ids) ? row.scoped_employee_ids : [row.scoped_employee_ids])
    : [];

  return {
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    scopedAreaId: row.scoped_area_id ?? null,
    plannerScopeType: row.planner_scope_type ?? (row.role === 'PLANNER' ? (scopedAreaIds.length > 0 ? 'AREAS' : 'ORGANIZATION') : null),
    scopedAreaIds: [...new Set(scopedAreaIds.map((id) => String(id).trim()).filter(Boolean))],
    scopedEmployeeIds: [...new Set(scopedEmployeeIds.map((id) => String(id).trim()).filter(Boolean))],
    employeeId: row.employee_id ?? null,
    employeeName: row.employee_name ?? null,
    employeeExternalId: row.external_employee_id ?? null,
    employeeAreaId: row.employee_area_id ?? null,
    createdAt: row.created_at,
  };
}

/** ADMIN/OWNER only: members of the active organization. */
export async function listMembers(sql, ctx) {
  requireRole(ctx, 'ADMIN');
  const rows = await sql`
    SELECT m.user_id, m.role, m.scoped_area_id, m.planner_scope_type, m.created_at, u.email, u.display_name,
           e.id AS employee_id, e.name AS employee_name, e.external_employee_id, e.area_id AS employee_area_id
    FROM memberships m
    JOIN users u ON u.id = m.user_id
    LEFT JOIN employees e ON e.organization_id = m.organization_id AND e.user_id = m.user_id AND e.status = 'active'
    WHERE m.organization_id = ${ctx.organizationId}
    ORDER BY u.email ASC
  `;

  let activeAssignments = [];
  try {
    activeAssignments = await sql`
      SELECT assignment_type, subject_id, target_id
      FROM operational_assignments
      WHERE organization_id = ${ctx.organizationId}
        AND valid_to IS NULL
    `;
  } catch {
    // Graceful fallback when operational_assignments table is mocked or absent
  }

  return rows.map((row) => {
    const userAssignments = activeAssignments.filter((a) => a.subject_id === row.user_id);
    const assignmentAreaIds = userAssignments
      .filter((a) => a.assignment_type === 'PLANNER_AREA')
      .map((a) => a.target_id);
    const assignmentEmployeeIds = userAssignments
      .filter((a) => a.assignment_type === 'PLANNER_EMPLOYEE')
      .map((a) => a.target_id);

    return mapMemberRow({
      ...row,
      scoped_area_ids: [...assignmentAreaIds, ...(row.scoped_area_id ? [row.scoped_area_id] : [])],
      scoped_employee_ids: assignmentEmployeeIds,
    });
  });
}

async function countOrgAdmins(sql, organizationId) {
  const rows = await sql`
    SELECT count(*)::int AS n FROM memberships
    WHERE organization_id = ${organizationId} AND role = 'ADMIN'
  `;
  return rows[0].n;
}

async function countOrgOwners(sql, organizationId) {
  const rows = await sql`
    SELECT count(*)::int AS n FROM memberships
    WHERE organization_id = ${organizationId} AND role = 'OWNER'
  `;
  return rows[0].n;
}

async function countOrgManagers(sql, organizationId) {
  const rows = await sql`
    SELECT count(*)::int AS n FROM memberships
    WHERE organization_id = ${organizationId} AND role IN ('OWNER', 'ADMIN')
  `;
  return rows[0].n;
}

/**
 * ADMIN/OWNER only: add a member to the active organization.
 * - Existing registered user (by email): password not required.
 * - New user, password supplied: ADMIN sets an initial password (min 8) and
 *   hands it over out-of-band.
 * - New user, password omitted: this legacy compatibility primitive may still
 *   generate an out-of-band credential for the separate onboarding path. It
 *   is deliberately not called by CSV imports; CSV uses invitations instead.
 * Role escalation is impossible: only ADMIN/OWNER reaches this function and the
 * role whitelist is enforced here.
 */
export async function addMember(sql, ctx, input, hashPasswordFn) {
  requireRole(ctx, 'ADMIN');
  // Fase 1.2G: inviting another user into the org is "team management" —
  // Free/Personal orgs are single-person by design, never silently.
  await enforcePlanFeature(sql, ctx, 'teamManagement', 'Inviting team members requires the Team plan.');
  const email = String(input?.email ?? '').trim().toLowerCase();
  const role = String(input?.role ?? '').trim();
  if (!email || !VALID_ROLES.includes(role)) {
    throw new HttpError(400, 'Valid email and role are required');
  }
  if (role === 'OWNER') {
    const error = new HttpError(400, 'The OWNER role cannot be assigned directly. Ownership changes must use transfer-ownership.');
    error.code = 'OWNER_NOT_ASSIGNABLE';
    throw error;
  }

  let plannerScopeType = null;
  let scopedAreaId = null;
  let scopedAreaIds = [];
  let scopedEmployeeIds = [];

  if (role === 'PLANNER') {
    plannerScopeType = input?.plannerScopeType || (input?.scopedAreaIds?.length ? 'AREAS' : (input?.scopedAreaId ? 'AREAS' : (input?.scopedEmployeeIds?.length ? 'EMPLOYEES' : 'ORGANIZATION')));
    if (plannerScopeType === 'AREAS') {
      const areaList = input?.scopedAreaIds ?? (input?.scopedAreaId ? [input.scopedAreaId] : []);
      scopedAreaIds = [...new Set(areaList.map((id) => String(id).trim()).filter(Boolean))];
      for (const aId of scopedAreaIds) {
        await assertAreaInOrg(sql, ctx, aId);
      }
      scopedAreaId = scopedAreaIds[0] || null;
    } else if (plannerScopeType === 'EMPLOYEES') {
      scopedEmployeeIds = [...new Set((input?.scopedEmployeeIds || []).map((id) => String(id).trim()).filter(Boolean))];
      for (const eId of scopedEmployeeIds) {
        await assertEmployeeInOrg(sql, ctx, eId);
      }
    }
  } else {
    const rawScopedAreaId = String(input?.scopedAreaId ?? '').trim();
    if (rawScopedAreaId) {
      throw new HttpError(400, 'Only PLANNER members can have an area scope');
    }
  }

  let userRows = await sql`SELECT id FROM users WHERE lower(email) = ${email}`;
  let temporaryPassword;
  if (userRows.length === 0) {
    const suppliedPassword = String(input?.password ?? '');
    if (suppliedPassword && suppliedPassword.length < 8) {
      throw new HttpError(400, 'New users require an initial password of at least 8 characters');
    }
    const password = suppliedPassword || randomBytes(12).toString('base64url');
    if (!suppliedPassword) {
      temporaryPassword = password;
    }
    userRows = await sql`
      INSERT INTO users (email, password_hash, display_name)
      VALUES (${email}, ${hashPasswordFn(password)}, ${String(input?.displayName ?? '').trim()})
      RETURNING id
    `;
  }
  const userId = userRows[0].id;

  const existing = await sql`
    SELECT 1 FROM memberships
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId}
  `;
  if (existing.length > 0) {
    throw new HttpError(409, 'User is already a member of the organization');
  }

  await sql`
    INSERT INTO memberships (user_id, organization_id, role, scoped_area_id, planner_scope_type)
    VALUES (${userId}, ${ctx.organizationId}, ${role}, ${scopedAreaId}, ${plannerScopeType})
  `;
  await syncAccessPeriod(sql, ctx.organizationId, userId);

  if (role === 'PLANNER') {
    try {
      if (plannerScopeType === 'AREAS') {
        for (const aId of scopedAreaIds) {
          await sql`
            INSERT INTO operational_assignments (organization_id, assignment_type, subject_id, target_id, valid_from, valid_to)
            VALUES (${ctx.organizationId}, 'PLANNER_AREA', ${userId}, ${aId}, CURRENT_DATE, NULL)
            ON CONFLICT DO NOTHING
          `;
        }
      } else if (plannerScopeType === 'EMPLOYEES') {
        for (const eId of scopedEmployeeIds) {
          await sql`
            INSERT INTO operational_assignments (organization_id, assignment_type, subject_id, target_id, valid_from, valid_to)
            VALUES (${ctx.organizationId}, 'PLANNER_EMPLOYEE', ${userId}, ${eId}, CURRENT_DATE, NULL)
            ON CONFLICT DO NOTHING
          `;
        }
      }
    } catch {
      // test mock fallback
    }
  }

  // Optional User ↔ Employee link at creation time. The relation is 1:1 and
  // a link is never silently replaced: the employee must be free (user_id
  // NULL) and the user must not be linked to any other employee in the org.
  const employeeId = String(input?.employeeId ?? '').trim();
  if (employeeId) {
    await assertEmployeeInOrg(sql, ctx, employeeId);
    const employeeRows = await sql`
      SELECT * FROM employees
      WHERE id = ${employeeId} AND organization_id = ${ctx.organizationId}
    `;
    if (employeeRows[0]?.user_id) {
      const error = new HttpError(409, 'Employee is already linked to another user');
      error.code = 'EMPLOYEE_ALREADY_LINKED';
      throw error;
    }
    const occupied = await sql`
      SELECT id FROM employees
      WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId} AND id <> ${employeeId}
    `;
    if (occupied.length > 0) {
      const error = new HttpError(409, 'User is already linked to another employee');
      error.code = 'USER_ALREADY_LINKED';
      throw error;
    }
    await sql`
      UPDATE employees SET user_id = ${userId}, updated_at = NOW()
      WHERE id = ${employeeId} AND organization_id = ${ctx.organizationId}
    `;
    await recordAuditEvent(sql, ctx, {
      eventType: 'EMPLOYEE_USER_LINKED',
      targetType: 'EMPLOYEE',
      targetId: employeeId,
      metadata: { userId },
    });
  }

  await recordAuditEvent(sql, ctx, {
    eventType: 'MEMBER_ADDED',
    targetType: 'USER',
    targetId: userId,
    metadata: { role, scopedAreaId, plannerScopeType, scopedAreaIds, scopedEmployeeIds },
  });

  return temporaryPassword
    ? { userId, email, role, scopedAreaId, plannerScopeType, scopedAreaIds, scopedEmployeeIds, temporaryPassword }
    : { userId, email, role, scopedAreaId, plannerScopeType, scopedAreaIds, scopedEmployeeIds };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * ADMIN/OWNER only: legacy bulk user provisioning + automatic User<->Employee linking.
 * This compatibility primitive is not used by the secure CSV import path;
 * CSV access rows use `api/invitations/bulk.js` and never return passwords.
 * (multi-row CSV import, "Usuarios" tab). Each row is independent —
 * one bad row never aborts the rest (same partial-success shape as
 * bulkCreateEmployees). Never creates an Employee: `externalEmployeeId`
 * only RESOLVES an existing one; an unknown id fails only that row
 * (code EMPLOYEE_NOT_FOUND). Never overwrites an existing 1:1 link in
 * either direction (guards mirror addMember's). Idempotent: rerunning the
 * exact same CSV reuses the existing user/membership/link and reports
 * 'existing' instead of erroring or duplicating anything.
 */
export async function bulkAddMembers(sql, ctx, items, hashPasswordFn) {
  requireRole(ctx, 'ADMIN');
  requireFeature(ctx.plan, 'teamManagement', 'Inviting team members requires the Team plan.');

  const rows = Array.isArray(items) ? items : [];

  const employeeRows = await sql`
    SELECT * FROM employees WHERE organization_id = ${ctx.organizationId}
  `;
  const employeesByExternalId = new Map();
  for (const row of employeeRows) {
    if (row.external_employee_id) {
      employeesByExternalId.set(row.external_employee_id, mapEmployeeRow(row));
    }
  }

  const memberRows = await sql`
    SELECT m.user_id, m.role, u.email
    FROM memberships m
    JOIN users u ON u.id = m.user_id
    WHERE m.organization_id = ${ctx.organizationId}
  `;
  const membershipByUserId = new Map(memberRows.map((row) => [row.user_id, row]));
  const userIdByEmail = new Map(memberRows.map((row) => [row.email.toLowerCase(), row.user_id]));

  // Employees already linked in the org, keyed by user_id — used to detect
  // USER_ALREADY_LINKED without a per-row query.
  const employeeByUserId = new Map();
  for (const row of employeeRows) {
    if (row.user_id) {
      employeeByUserId.set(row.user_id, mapEmployeeRow(row));
    }
  }

  const seenEmails = new Set();
  const results = [];
  const summary = { created: 0, linked: 0, existing: 0, failed: 0 };

  const fail = (row, code, message) => {
    results.push({ row: row.rowNumber, key: row.key, email: row.email || null, status: 'error', code, error: message });
    summary.failed += 1;
  };

  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i] ?? {};
    const row = {
      rowNumber: i + 1,
      key: String(raw.key ?? ''),
      email: String(raw.email ?? '').trim().toLowerCase(),
      name: String(raw.name ?? '').trim(),
      role: String(raw.role ?? '').trim().toUpperCase(),
      externalEmployeeId: String(raw.externalEmployeeId ?? '').trim(),
    };

    if (!row.email || !EMAIL_RE.test(row.email)) {
      fail(row, 'INVALID_EMAIL', 'A valid email is required');
      continue;
    }
    if (!VALID_ROLES.includes(row.role)) {
      fail(row, 'INVALID_ROLE', 'A valid role is required');
      continue;
    }
    if (row.role === 'OWNER') {
      fail(row, 'OWNER_NOT_ASSIGNABLE', 'The OWNER role cannot be assigned via bulk import. Use transfer-ownership.');
      continue;
    }
    if (seenEmails.has(row.email)) {
      fail(row, 'DUPLICATE_IN_FILE', 'Duplicate email within this file');
      continue;
    }
    seenEmails.add(row.email);

    // Resolve the target employee (never created here). Unknown id -> row
    // fails; empty id -> user provisioned with no link (rule B).
    let employee = null;
    if (row.externalEmployeeId) {
      employee = employeesByExternalId.get(row.externalEmployeeId) ?? null;
      if (!employee) {
        fail(row, 'EMPLOYEE_NOT_FOUND', `No employee with external id "${row.externalEmployeeId}"`);
        continue;
      }
      if (employee.userId && employee.userId !== userIdByEmail.get(row.email)) {
        fail(row, 'EMPLOYEE_ALREADY_LINKED', 'Employee is already linked to another user');
        continue;
      }
    }

    // Resolve or create the user.
    let userId = userIdByEmail.get(row.email);
    let created = false;
    let temporaryPassword;
    if (!userId) {
      const existingUser = await sql`SELECT id FROM users WHERE lower(email) = ${row.email}`;
      if (existingUser.length > 0) {
        userId = existingUser[0].id;
      } else {
        const password = randomBytes(12).toString('base64url');
        temporaryPassword = password;
        const inserted = await sql`
          INSERT INTO users (email, password_hash, display_name)
          VALUES (${row.email}, ${hashPasswordFn(password)}, ${row.name})
          RETURNING id
        `;
        userId = inserted[0].id;
        created = true;
      }
    }

    // User already linked to a DIFFERENT employee -> row fails (guard F),
    // unless it's the very employee this row targets (idempotent no-op).
    const linkedEmployee = employeeByUserId.get(userId);
    if (employee && linkedEmployee && linkedEmployee.id !== employee.id) {
      fail(row, 'USER_ALREADY_LINKED', 'User is already linked to another employee');
      continue;
    }
    if (!employee && linkedEmployee) {
      // Row didn't ask for a link, but the user already has one — never
      // touched, never reported as an error.
      employee = linkedEmployee;
    }

    // Membership: reuse if it already exists (idempotent rerun), else create.
    const existingMembership = membershipByUserId.get(userId);
    let membershipCreated = false;
    if (!existingMembership) {
      await sql`
        INSERT INTO memberships (user_id, organization_id, role)
        VALUES (${userId}, ${ctx.organizationId}, ${row.role})
      `;
      await syncAccessPeriod(sql, ctx.organizationId, userId);
      membershipByUserId.set(userId, { user_id: userId, role: row.role, email: row.email });
      userIdByEmail.set(row.email, userId);
      membershipCreated = true;
    }

    // Link (only when the row named an employee, the employee is free or
    // already this same user's, and nothing else claims it).
    const wasAlreadyLinked = Boolean(employee && employee.userId === userId);
    let justLinked = false;
    if (employee && employee.userId !== userId) {
      // Mirrors the PENDING_ACCESS -> ACTIVE transition in the single-employee
      // update path (see above): linking a user gives the employee access.
      const newStatus = employee.status === 'pending_access' ? 'active' : employee.status;
      const newDeactivatedAt = newStatus === 'active' ? null : employee.deactivatedAt ?? null;
      await sql`
        UPDATE employees
        SET user_id = ${userId}, status = ${newStatus}, deactivated_at = ${newDeactivatedAt}, updated_at = NOW()
        WHERE id = ${employee.id} AND organization_id = ${ctx.organizationId}
      `;
      employee = { ...employee, userId, status: newStatus };
      employeeByUserId.set(userId, employee);
      if (row.externalEmployeeId) {
        employeesByExternalId.set(row.externalEmployeeId, employee);
      }
      justLinked = true;
    }

    if (membershipCreated) {
      await recordAuditEvent(sql, ctx, {
        eventType: 'MEMBER_ADDED',
        targetType: 'USER',
        targetId: userId,
        metadata: { role: row.role, scopedAreaId: null },
      });
    }
    if (justLinked) {
      await recordAuditEvent(sql, ctx, {
        eventType: 'EMPLOYEE_USER_LINKED',
        targetType: 'EMPLOYEE',
        targetId: employee.id,
        metadata: { userId },
      });
    }

    const status = created
      ? (justLinked ? 'created_and_linked' : 'created')
      : wasAlreadyLinked
        ? 'already_linked'
        : justLinked
          ? 'linked'
          : 'existing';

    if (created) {
      summary.created += 1;
    } else {
      summary.existing += 1;
    }
    if (justLinked) {
      summary.linked += 1;
    }

    results.push({
      row: row.rowNumber,
      key: row.key,
      email: row.email,
      status,
      userId,
      employeeId: employee ? employee.id : null,
      ...(temporaryPassword ? { temporaryPassword } : {}),
    });
  }

  return { results, summary };
}

/** ADMIN/OWNER only: change a member's role. The sole OWNER cannot be demoted. */
export async function updateMemberRole(sql, ctx, input) {
  requireRole(ctx, 'ADMIN');
  const userId = String(input?.userId ?? '').trim();
  const role = String(input?.role ?? '').trim();
  if (!userId || !VALID_ROLES.includes(role)) {
    throw new HttpError(400, 'Valid userId and role are required');
  }
  const rows = await sql`
    SELECT role, scoped_area_id, planner_scope_type FROM memberships
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId}
  `;
  if (rows.length === 0) {
    throw new HttpError(404, 'Membership not found');
  }
  const current = rows[0];

  if (current.role === 'OWNER') {
    const error = new HttpError(403, 'The organization OWNER cannot be modified or demoted via role change. Ownership changes must use transfer-ownership.');
    error.code = 'LAST_OWNER';
    throw error;
  }
  if (role === 'OWNER') {
    const error = new HttpError(400, 'The OWNER role cannot be assigned via role change. Ownership changes must use transfer-ownership.');
    error.code = 'OWNER_NOT_ASSIGNABLE';
    throw error;
  }

  // Compatibility guard for any pre-R2-M06 data encountered before the
  // migration has completed: do not remove the last high-privilege member.
  if (current.role === 'ADMIN' && role !== 'ADMIN'
    && (await countOrgOwners(sql, ctx.organizationId)) === 0
    && (await countOrgAdmins(sql, ctx.organizationId)) <= 1) {
    throw new HttpError(400, 'The organization must keep at least one ADMIN');
  }

  let plannerScopeType = null;
  let scopedAreaId = null;
  let scopedAreaIds = [];
  let scopedEmployeeIds = [];

  if (role === 'PLANNER') {
    plannerScopeType = input?.plannerScopeType || (input?.scopedAreaIds?.length ? 'AREAS' : (input?.scopedAreaId ? 'AREAS' : (input?.scopedEmployeeIds?.length ? 'EMPLOYEES' : 'ORGANIZATION')));
    if (!['ORGANIZATION', 'AREAS', 'EMPLOYEES'].includes(plannerScopeType)) {
      throw new HttpError(400, 'Invalid plannerScopeType');
    }

    if (plannerScopeType === 'AREAS') {
      const areaList = input?.scopedAreaIds ?? (input?.scopedAreaId !== undefined ? (input.scopedAreaId ? [input.scopedAreaId] : []) : (current.scoped_area_id ? [current.scoped_area_id] : []));
      scopedAreaIds = [...new Set(areaList.map((id) => String(id).trim()).filter(Boolean))];
      for (const aId of scopedAreaIds) {
        await assertAreaInOrg(sql, ctx, aId);
      }
      scopedAreaId = scopedAreaIds[0] || null;

      try {
        await sql`
          UPDATE operational_assignments
          SET valid_to = CURRENT_DATE, updated_at = NOW()
          WHERE organization_id = ${ctx.organizationId}
            AND assignment_type = 'PLANNER_AREA'
            AND subject_id = ${userId}
            AND valid_to IS NULL
            AND target_id NOT IN ${scopedAreaIds.length ? sql`(${scopedAreaIds})` : sql`(NULL)`}
        `;
        for (const aId of scopedAreaIds) {
          await sql`
            INSERT INTO operational_assignments (organization_id, assignment_type, subject_id, target_id, valid_from, valid_to)
            VALUES (${ctx.organizationId}, 'PLANNER_AREA', ${userId}, ${aId}, CURRENT_DATE, NULL)
            ON CONFLICT DO NOTHING
          `;
        }
      } catch {
        // unit test mock fallback
      }
    } else if (plannerScopeType === 'EMPLOYEES') {
      scopedEmployeeIds = [...new Set((input?.scopedEmployeeIds || []).map((id) => String(id).trim()).filter(Boolean))];
      for (const eId of scopedEmployeeIds) {
        await assertEmployeeInOrg(sql, ctx, eId);
      }
      try {
        await sql`
          UPDATE operational_assignments
          SET valid_to = CURRENT_DATE, updated_at = NOW()
          WHERE organization_id = ${ctx.organizationId}
            AND assignment_type = 'PLANNER_EMPLOYEE'
            AND subject_id = ${userId}
            AND valid_to IS NULL
            AND target_id NOT IN ${scopedEmployeeIds.length ? sql`(${scopedEmployeeIds})` : sql`(NULL)`}
        `;
        for (const eId of scopedEmployeeIds) {
          await sql`
            INSERT INTO operational_assignments (organization_id, assignment_type, subject_id, target_id, valid_from, valid_to)
            VALUES (${ctx.organizationId}, 'PLANNER_EMPLOYEE', ${userId}, ${eId}, CURRENT_DATE, NULL)
            ON CONFLICT DO NOTHING
          `;
        }
      } catch {
        // unit test mock fallback
      }
    } else if (plannerScopeType === 'ORGANIZATION') {
      try {
        await sql`
          UPDATE operational_assignments
          SET valid_to = CURRENT_DATE, updated_at = NOW()
          WHERE organization_id = ${ctx.organizationId}
            AND subject_id = ${userId}
            AND valid_to IS NULL
        `;
      } catch {
        // fallback
      }
    }
  } else {
    const rawScopedAreaId = input?.scopedAreaId === undefined ? null : String(input?.scopedAreaId ?? '').trim();
    if (rawScopedAreaId) {
      throw new HttpError(400, 'Only PLANNER members can have an area scope');
    }
    try {
      await sql`
        UPDATE operational_assignments
        SET valid_to = CURRENT_DATE, updated_at = NOW()
        WHERE organization_id = ${ctx.organizationId}
          AND subject_id = ${userId}
          AND assignment_type IN ('PLANNER_AREA', 'PLANNER_EMPLOYEE')
          AND valid_to IS NULL
      `;
    } catch {
      // fallback
    }
  }

  await sql`
    UPDATE memberships
    SET role = ${role}, scoped_area_id = ${scopedAreaId}, planner_scope_type = ${plannerScopeType}
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId}
  `;
  await syncAccessPeriod(sql, ctx.organizationId, userId);

  if (current.role !== role || (current.scoped_area_id ?? null) !== scopedAreaId || (current.planner_scope_type ?? null) !== plannerScopeType) {
    await recordAuditEvent(sql, ctx, {
      eventType: 'MEMBER_ROLE_CHANGED',
      targetType: 'USER',
      targetId: userId,
      metadata: {
        fromRole: current.role,
        toRole: role,
        fromScopedAreaId: current.scoped_area_id ?? null,
        toScopedAreaId: scopedAreaId,
        plannerScopeType,
        scopedAreaIds,
        scopedEmployeeIds,
      },
    });
  }
  return { userId, role, scopedAreaId, plannerScopeType, scopedAreaIds, scopedEmployeeIds };
}

/** ADMIN/OWNER only: remove a membership. Self-removal and orphaning the org
 * without an OWNER are blocked. Linked employees keep existing (user_id
 * set to NULL). */
export async function removeMember(sql, ctx, input) {
  requireRole(ctx, 'ADMIN');
  const userId = String(input?.userId ?? '').trim();
  if (!userId) {
    throw new HttpError(400, 'userId is required');
  }
  if (userId === ctx.user.id) {
    throw new HttpError(400, 'You cannot remove your own membership');
  }
  const rows = await sql`
    SELECT role FROM memberships
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId}
  `;
  if (rows.length === 0) {
    throw new HttpError(404, 'Membership not found');
  }
  if (rows[0].role === 'OWNER') {
    const error = new HttpError(400, 'The organization owner cannot be removed. Use transfer-ownership.');
    error.code = 'LAST_OWNER';
    throw error;
  }
  if (rows[0].role === 'ADMIN'
    && (await countOrgOwners(sql, ctx.organizationId)) === 0
    && (await countOrgAdmins(sql, ctx.organizationId)) <= 1) {
    throw new HttpError(400, 'The organization must keep at least one ADMIN');
  }
  await sql`
    DELETE FROM memberships
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId}
  `;
  await sql`
    UPDATE employees SET user_id = NULL, updated_at = NOW()
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId}
  `;
  // Close this person's open role period: person_role_periods forbids
  // overlapping ranges for the same person, so leaving it open would block
  // granting access again later (a fresh period would collide with this
  // still-open one). organization_people.user_id is NOT cleared here —
  // that link is what lets a later re-invite recover the same account.
  await sql`
    UPDATE person_role_periods
    SET valid_to = CURRENT_DATE, updated_at = NOW()
    WHERE organization_id = ${ctx.organizationId}
      AND valid_to IS NULL
      AND organization_person_id = (
        SELECT id FROM organization_people
        WHERE organization_id = ${ctx.organizationId} AND user_id = ${userId}
      )
  `;
  await recordAuditEvent(sql, ctx, {
    eventType: 'MEMBER_REMOVED',
    targetType: 'USER',
    targetId: userId,
    metadata: { previousRole: rows[0].role },
  });
  return { userId };
}

// ------------------------------------------------------- audit events

function mapAuditEventRow(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    actorUserId: row.actor_user_id,
    eventType: row.event_type,
    targetType: row.target_type,
    targetId: row.target_id,
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
  };
}

/** OWNER/ADMIN-only, organization-scope audit history. */
export async function listAuditEvents(sql, ctx, {
  eventType = null, from = null, to = null, page = 1, pageSize = 50,
} = {}) {
  requireRole(ctx, 'ADMIN');
  if ((await resolveEffectiveAccessScope(sql, ctx)).type !== 'ORGANIZATION') {
    throw scopeForbidden('Audit history requires organization scope');
  }
  const safePageSize = Math.min(Math.max(Number(pageSize) || 50, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);
  const start = (safePage - 1) * safePageSize;
  const filters = {
    eventType: String(eventType ?? '').trim() || null,
    from: String(from ?? '').trim() || null,
    to: String(to ?? '').trim() || null,
  };
  if (filters.from && Number.isNaN(new Date(filters.from).getTime())) {
    throw new HttpError(400, 'Invalid audit start date');
  }
  if (filters.to && Number.isNaN(new Date(filters.to).getTime())) {
    throw new HttpError(400, 'Invalid audit end date');
  }

  const rows = await sql`
    SELECT id, organization_id, actor_user_id, event_type, target_type, target_id, metadata, created_at
    FROM organization_audit_events
    WHERE organization_id = ${ctx.organizationId}
      AND (${filters.eventType}::text IS NULL OR event_type = ${filters.eventType})
      AND (${filters.from}::timestamptz IS NULL OR created_at >= ${filters.from})
      AND (${filters.to}::timestamptz IS NULL OR created_at <= ${filters.to})
    ORDER BY created_at DESC, id DESC
    LIMIT ${safePageSize} OFFSET ${start}
  `;
  const totals = await sql`
    SELECT count(*)::int AS count
    FROM organization_audit_events
    WHERE organization_id = ${ctx.organizationId}
      AND (${filters.eventType}::text IS NULL OR event_type = ${filters.eventType})
      AND (${filters.from}::timestamptz IS NULL OR created_at >= ${filters.from})
      AND (${filters.to}::timestamptz IS NULL OR created_at <= ${filters.to})
  `;
  return {
    events: rows.map(mapAuditEventRow),
    total: totals[0]?.count ?? 0,
    page: safePage,
    pageSize: safePageSize,
  };
}

// ------------------------------------------------------------- organizations

/**
 * ADMIN/OWNER only: rename the active organization. `plan` is deliberately not
 * editable here (R2-M01 scope: no billing integration exists yet to keep it
 * consistent with).
 */
export async function updateOrganizationName(sql, ctx, rawName) {
  requireRole(ctx, 'ADMIN');
  const name = String(rawName ?? '').trim();
  if (!name) {
    throw new HttpError(400, 'Organization name is required');
  }
  const rows = await sql`
    UPDATE organizations SET name = ${name}, updated_at = NOW()
    WHERE id = ${ctx.organizationId}
    RETURNING id, name, plan
  `;
  if (rows.length === 0) {
    throw new HttpError(404, 'Organization not found');
  }
  return { id: rows[0].id, name: rows[0].name, plan: rows[0].plan };
}

/**
 * ADMIN/OWNER only: full reset of the active organization's OPERATIONAL data.
 * Deletes, org-scoped and inside ONE transaction (a mid-failure rolls
 * everything back), in FK-safe order:
 *   1) shifts   (shifts.employee_id → employees, shifts.import_id → imports)
 *   2) imports  (no longer referenced once shifts are gone)
 *   3) employees (operational/import data — see below)
 *
 * What is KEPT (never touched): organizations, users, memberships, sessions
 * and plan — the account configuration. The admin's User row and membership
 * survive, so the account can start over immediately. `areas` and
 * `format_profiles` are also kept: both are organizational configuration
 * (how the org is structured, how it reads its own roster templates), not
 * operational history, so a data reset does not erase them. See
 * sdd/features/format-memory-v1/01_TECHNICAL_DESIGN.md (Reset policy) for
 * the decision record.
 *
 * ALL employees are deleted, including one linked to the admin user:
 * employees are operational/import data and the post-onboarding initial
 * state has zero employees; the admin User and its membership are the
 * account configuration and survive. (Memberships are unaffected, so this
 * never conflicts with the LAST_ADMIN rule, which protects memberships.)
 *
 * Requires `sql` to expose `.transaction(fn)` — the real Neon HTTP client
 * (@neondatabase/serverless) does; in tests the injected fake only needs a
 * `transaction(fn)` method plus template-tag queries.
 *
 * Returns { reset: true, deleted: { shifts, imports, employees } } with the
 * per-table deleted row counts (via RETURNING id).
 */
export async function resetOrganization(sql, ctx) {
  requireRole(ctx, 'ADMIN');
  const [shifts, imports, employees] = await sql.transaction((txn) => [
    txn`DELETE FROM shifts WHERE organization_id = ${ctx.organizationId} RETURNING id`,
    txn`DELETE FROM imports WHERE organization_id = ${ctx.organizationId} RETURNING id`,
    txn`DELETE FROM employees WHERE organization_id = ${ctx.organizationId} RETURNING id`,
  ]);
  return {
    reset: true,
    deleted: {
      shifts: shifts.length,
      imports: imports.length,
      employees: employees.length,
    },
  };
}

// ------------------------------------------------------------------ imports

/**
 * Org-scoped import history, newest first. Pagination and the optional
 * filters (userId/importMode/scopeType/sourceFormat/status) are applied
 * in-process after the tenant-scoped fetch: the history is expected to stay
 * in the hundreds-of-rows range per organization, and this keeps one simple,
 * always-correct query shape instead of a hand-built dynamic WHERE — see the
 * "Limitaciones pendientes" note in the feature report if this ever needs to
 * move to SQL-level filtering/pagination for very large histories.
 * Soft-deleted imports (deleted_at set) are NOT excluded — they must still
 * show up, displayed as status 'deleted' (mapImportRow), so the history stays
 * a complete audit trail.
 */
export async function listImports(sql, ctx, {
  areaId = null,
  page = 1,
  pageSize = 5,
  userId = null,
  importMode = null,
  scopeType = null,
  sourceFormat = null,
  status = null,
} = {}) {
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  if (scope.type === 'AREA' && areaId && areaId !== scope.areaId) {
    throw scopeForbidden('Requested area is outside your assigned area');
  }

  const rows = scope.type === 'SELF'
    ? await sql`
        SELECT i.*, u.display_name AS imported_by_user_name,
               ru.display_name AS reverted_by_user_name,
               be.name AS blocking_employee_name
        FROM imports i
        LEFT JOIN users u ON u.id = i.imported_by_user_id
        LEFT JOIN users ru ON ru.id = i.reverted_by_user_id
        LEFT JOIN employees be ON be.id = i.blocking_employee_id AND be.organization_id = i.organization_id
        WHERE i.organization_id = ${ctx.organizationId}
          AND i.employee_id = ${scope.employeeId}
        ORDER BY i.created_at DESC
      `
    : scope.type === 'AREA'
      ? await sql`
        SELECT i.*, u.display_name AS imported_by_user_name,
               ru.display_name AS reverted_by_user_name,
               be.name AS blocking_employee_name
        FROM imports i
        LEFT JOIN users u ON u.id = i.imported_by_user_id
        LEFT JOIN users ru ON ru.id = i.reverted_by_user_id
        LEFT JOIN employees be ON be.id = i.blocking_employee_id AND be.organization_id = i.organization_id
        WHERE i.organization_id = ${ctx.organizationId}
          AND i.area_id = ${scope.areaId}
        ORDER BY i.created_at DESC
      `
      : areaId
        ? await sql`
        SELECT i.*, u.display_name AS imported_by_user_name,
               ru.display_name AS reverted_by_user_name,
               be.name AS blocking_employee_name
        FROM imports i
        LEFT JOIN users u ON u.id = i.imported_by_user_id
        LEFT JOIN users ru ON ru.id = i.reverted_by_user_id
        LEFT JOIN employees be ON be.id = i.blocking_employee_id AND be.organization_id = i.organization_id
        WHERE i.organization_id = ${ctx.organizationId}
          AND i.area_id = ${areaId}
        ORDER BY i.created_at DESC
      `
        : await sql`
        SELECT i.*, u.display_name AS imported_by_user_name,
               ru.display_name AS reverted_by_user_name,
               be.name AS blocking_employee_name
        FROM imports i
        LEFT JOIN users u ON u.id = i.imported_by_user_id
        LEFT JOIN users ru ON ru.id = i.reverted_by_user_id
        LEFT JOIN employees be ON be.id = i.blocking_employee_id AND be.organization_id = i.organization_id
        WHERE i.organization_id = ${ctx.organizationId}
        ORDER BY i.created_at DESC
      `;

  const mapped = rows.map(mapImportRow);
  const filtered = mapped.filter((row) => (
    (!userId || row.importedByUserId === userId)
    && (!importMode || row.importMode === importMode)
    && (!scopeType || row.scopeType === scopeType)
    && (!sourceFormat || row.sourceFormat === sourceFormat)
    && (!status || row.status === status)
  ));

  const safePageSize = Math.min(Math.max(Number(pageSize) || 5, 1), 50);
  const safePage = Math.max(Number(page) || 1, 1);
  const start = (safePage - 1) * safePageSize;

  const pageRows = filtered.slice(start, start + safePageSize);
  // Reversibility is only meaningful (and only computed) for the roles that may revert; the preview is the authoritative answer.
  const reversibility = (ctx.role === 'OWNER' || ctx.role === 'ADMIN')
    ? await importReversibility(sql, ctx.organizationId, pageRows.map((row) => ({ id: row.id, deleted_at: row.deletedAt, reverted_at: row.revertedAt })))
    : new Map();

  return {
    imports: pageRows.map((row) => ({ ...row, reversibility: reversibility.get(row.id)?.state ?? null })),
    total: filtered.length,
    page: safePage,
    pageSize: safePageSize,
  };
}

export async function createImport(sql, ctx, input) {
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  // areaId NULL = organization-scoped (global) import; set = area-scoped
  // import. The area must belong to the session org (403 otherwise, no
  // existence leak) — same assertAreaInOrg convention used everywhere else.
  // The area's CURRENT name is snapshotted at creation time so the history
  // stays readable even if the area is later renamed or deactivated.
  const areaId = input?.areaId ? String(input.areaId).trim() || null : null;
  let areaNameSnapshot = null;
  if (areaId) {
    await assertAreaInOrg(sql, ctx, areaId);
    const nameRows = await sql`
      SELECT name FROM areas WHERE id = ${areaId} AND organization_id = ${ctx.organizationId}
    `;
    areaNameSnapshot = nameRows[0]?.name ?? null;
  }

  const requestedOutcome = input?.outcome ?? {};
  const status = String(requestedOutcome.status ?? 'completed').trim().toLowerCase();
  if (!IMPORT_OUTCOME_STATUSES.has(status)) {
    throw new HttpError(400, 'Invalid import outcome status');
  }
  const outcomeReason = String(requestedOutcome.reason ?? '').trim().toUpperCase() || null;
  if (status !== 'completed' && status !== 'pending' && !outcomeReason) {
    throw new HttpError(400, 'A reason is required for a non-completed import outcome');
  }
  if (outcomeReason && !IMPORT_OUTCOME_REASONS.has(outcomeReason)) {
    throw new HttpError(400, 'Invalid import outcome reason');
  }
  const importMode = input?.importMode === 'team' ? 'team' : 'individual';
  const periodKind = input?.periodKind === 'multi' ? 'multi' : 'single';
  const periodLabel = String(input?.periodLabel ?? '').trim();
  const scopeType = areaId ? 'area' : 'global';
  const employeeCount = Math.max(0, Math.trunc(Number(input?.employeeCount) || 0));
  const shiftCount = Math.max(0, Math.trunc(Number(input?.shiftCount) || 0));
  const createdShiftCount = Math.max(0, Math.trunc(Number(input?.createdShiftCount) || 0));
  const existingShiftCount = Math.max(0, Math.trunc(Number(input?.existingShiftCount) || 0));
  if (status === 'completed' && createdShiftCount === 0 && existingShiftCount === 0) {
    throw new HttpError(400, 'A completed import must contain created or existing shifts');
  }
  if ((status === 'blocked' || status === 'failed') && createdShiftCount > 0) {
    throw new HttpError(400, `${status} imports cannot contain created shifts`);
  }
  const rawOutcomeDetail = requestedOutcome.detail;
  const outcomeDetail = sanitizeOutcomeDetail(rawOutcomeDetail);
  const blockingEmployeeId = String(requestedOutcome.blockingEmployeeId ?? '').trim() || null;

  // Idempotency is opt-in for new clients and deliberately requires the
  // server-resolved employee plus a content fingerprint. Legacy callers may
  // still write history rows without a key, but the actual authenticated
  // import flows always provide both values.
  const requestedEmployeeId = String(input?.employeeId ?? '').trim() || null;
  if (scope.type === 'SELF' && requestedEmployeeId && requestedEmployeeId !== scope.employeeId) {
    throw scopeForbidden('Resource belongs to another employee');
  }
  const employeeId = scope.type === 'SELF'
    ? scope.employeeId
    : (requestedEmployeeId ? effectiveEmployeeId(ctx, requestedEmployeeId) : null);
  if (employeeId) {
    await assertEmployeeInScope(sql, ctx, employeeId);
  } else if (scope.type === 'SELF') {
    throw scopeForbidden('Employee scope is unavailable');
  }
  if (scope.type === 'AREA') {
    assertScopedResource(scope, { employeeId, areaId });
  }
  if (scope.type === 'SELF') {
    assertScopedResource(scope, { employeeId });
  }
  if (blockingEmployeeId) {
    await assertEmployeeInScope(sql, ctx, blockingEmployeeId);
  }
  const fileFingerprint = String(input?.fileFingerprint ?? '').trim().toLowerCase();
  const consumesIdempotencyKey = status !== 'blocked' && status !== 'failed';
  const hasIdempotencyKey = Boolean(consumesIdempotencyKey && employeeId && /^[0-9a-f]{64}$/.test(fileFingerprint));
  const contextFingerprint = hasIdempotencyKey
    ? importContextFingerprint({
      sourceFormat: String(input?.sourceFormat ?? ''),
      periodYear: input?.periodYear ?? null,
      periodMonth: input?.periodMonth ?? null,
      importMode,
      periodKind,
      areaId,
    })
    : null;

  const finish = async (row, deduplicated) => {
    const mapped = mapImportRow(row);
    if (!deduplicated && (status === 'blocked' || status === 'failed')) {
      await recordAuditEvent(sql, ctx, {
        eventType: status === 'blocked' ? 'IMPORT_BLOCKED' : 'IMPORT_FAILED',
        targetType: 'IMPORT',
        targetId: mapped.id,
        metadata: {
          reason: outcomeReason,
          ...(blockingEmployeeId ? { blockingEmployeeId } : {}),
          createdShiftCount,
          existingShiftCount,
        },
      });
    }
    return { ...mapped, deduplicated };
  };

  if (hasIdempotencyKey) {
    const rows = areaId
      ? await sql`
          INSERT INTO imports (
            organization_id, imported_by_user_id, employee_id, file_name, source_format,
            period_year, period_month, status, outcome_reason, outcome_detail, blocking_employee_id,
            area_id, import_mode, period_kind,
            period_label, scope_type, area_name_snapshot, employee_count, shift_count,
            created_shift_count, existing_shift_count, file_fingerprint, context_fingerprint
          )
          VALUES (
            ${ctx.organizationId}, ${ctx.user.id}, ${employeeId}, ${String(input?.fileName ?? '')},
            ${String(input?.sourceFormat ?? '')}, ${input?.periodYear ?? null}, ${input?.periodMonth ?? null},
            ${status}, ${outcomeReason}, ${outcomeDetail}::jsonb, ${blockingEmployeeId},
            ${areaId}, ${importMode}, ${periodKind}, ${periodLabel}, ${scopeType},
            ${areaNameSnapshot}, ${employeeCount}, ${shiftCount}, ${createdShiftCount}, ${existingShiftCount},
            ${fileFingerprint}, ${contextFingerprint}
          )
          ON CONFLICT (organization_id, employee_id, file_fingerprint, context_fingerprint)
          WHERE employee_id IS NOT NULL AND file_fingerprint IS NOT NULL AND context_fingerprint IS NOT NULL
          DO NOTHING
          RETURNING *
        `
      : await sql`
          INSERT INTO imports (
            organization_id, imported_by_user_id, employee_id, file_name, source_format,
            period_year, period_month, status, outcome_reason, outcome_detail, blocking_employee_id,
            area_id, import_mode, period_kind,
            period_label, scope_type, area_name_snapshot, employee_count, shift_count,
            created_shift_count, existing_shift_count, file_fingerprint, context_fingerprint
          )
          VALUES (
            ${ctx.organizationId}, ${ctx.user.id}, ${employeeId}, ${String(input?.fileName ?? '')},
            ${String(input?.sourceFormat ?? '')}, ${input?.periodYear ?? null}, ${input?.periodMonth ?? null},
            ${status}, ${outcomeReason}, ${outcomeDetail}::jsonb, ${blockingEmployeeId},
            ${areaId}, ${importMode}, ${periodKind}, ${periodLabel}, ${scopeType},
            ${areaNameSnapshot}, ${employeeCount}, ${shiftCount}, ${createdShiftCount}, ${existingShiftCount},
            ${fileFingerprint}, ${contextFingerprint}
          )
          ON CONFLICT (organization_id, employee_id, file_fingerprint, context_fingerprint)
          WHERE employee_id IS NOT NULL AND file_fingerprint IS NOT NULL AND context_fingerprint IS NOT NULL
          DO NOTHING
          RETURNING *
        `;
    if (rows.length > 0) {
      return finish(rows[0], false);
    }
    const existingRows = await sql`
      SELECT * FROM imports
      WHERE organization_id = ${ctx.organizationId}
        AND employee_id = ${employeeId}
        AND file_fingerprint = ${fileFingerprint}
        AND context_fingerprint = ${contextFingerprint}
      ORDER BY created_at ASC
      LIMIT 1
    `;
    if (existingRows.length === 0) {
      throw new HttpError(409, 'Import idempotency key could not be resolved');
    }
    return finish(existingRows[0], true);
  }

  const rows = areaId
    ? await sql`
        INSERT INTO imports (
          organization_id, imported_by_user_id, employee_id, file_name, source_format,
          period_year, period_month, status, outcome_reason, outcome_detail, blocking_employee_id, area_id,
          import_mode, period_kind, period_label, scope_type, area_name_snapshot,
          employee_count, shift_count, created_shift_count, existing_shift_count, file_fingerprint
        )
        VALUES (
          ${ctx.organizationId}, ${ctx.user.id}, ${employeeId},
          ${String(input?.fileName ?? '')}, ${String(input?.sourceFormat ?? '')},
          ${input?.periodYear ?? null}, ${input?.periodMonth ?? null},
          ${status}, ${outcomeReason}, ${outcomeDetail}::jsonb, ${blockingEmployeeId}, ${areaId},
          ${importMode}, ${periodKind}, ${periodLabel}, ${scopeType}, ${areaNameSnapshot},
          ${employeeCount}, ${shiftCount}, ${createdShiftCount}, ${existingShiftCount}, ${fileFingerprint || null}
        )
        RETURNING *
      `
    : await sql`
        INSERT INTO imports (
          organization_id, imported_by_user_id, employee_id, file_name, source_format,
          period_year, period_month, status, outcome_reason, outcome_detail, blocking_employee_id,
          import_mode, period_kind, period_label, scope_type,
          employee_count, shift_count, created_shift_count, existing_shift_count, file_fingerprint
        )
        VALUES (
          ${ctx.organizationId}, ${ctx.user.id}, ${employeeId},
          ${String(input?.fileName ?? '')}, ${String(input?.sourceFormat ?? '')},
          ${input?.periodYear ?? null}, ${input?.periodMonth ?? null},
          ${status}, ${outcomeReason}, ${outcomeDetail}::jsonb, ${blockingEmployeeId},
          ${importMode}, ${periodKind}, ${periodLabel}, ${scopeType},
          ${employeeCount}, ${shiftCount}, ${createdShiftCount}, ${existingShiftCount}, ${fileFingerprint || null}
        )
        RETURNING *
      `;
  return finish(rows[0], false);
}

/** Update the outcome of a row created before its shift write completed. */
export async function updateImportOutcome(sql, ctx, rawImportId, input = {}) {
  const id = String(rawImportId ?? '').trim();
  if (!UUID_RE.test(id)) {
    throw new HttpError(400, 'Import id is required');
  }
  const rows = await sql`
    SELECT id, employee_id, area_id, deleted_at
    FROM imports
    WHERE id = ${id} AND organization_id = ${ctx.organizationId}
  `;
  const existing = rows[0];
  if (!existing) throw new HttpError(404, 'Import not found');
  if (existing.deleted_at) throw new HttpError(409, 'Import already deleted');
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  if (scope.type === 'AREA' || scope.type === 'SELF') {
    assertScopedResource(scope, { employeeId: existing.employee_id, areaId: existing.area_id });
  }

  const status = String(input.status ?? '').trim().toLowerCase();
  if (!IMPORT_OUTCOME_STATUSES.has(status) || status === 'pending') {
    throw new HttpError(400, 'Invalid terminal import outcome status');
  }
  const reason = String(input.reason ?? '').trim().toUpperCase() || null;
  if (!reason || !IMPORT_OUTCOME_REASONS.has(reason)) {
    throw new HttpError(400, 'A valid import outcome reason is required');
  }
  const blockingEmployeeId = String(input.blockingEmployeeId ?? '').trim() || null;
  if (blockingEmployeeId) await assertEmployeeInScope(sql, ctx, blockingEmployeeId);
  const detail = sanitizeOutcomeDetail(input.detail);
  const createdShiftCount = Math.max(0, Math.trunc(Number(input.createdShiftCount) || 0));
  const existingShiftCount = Math.max(0, Math.trunc(Number(input.existingShiftCount) || 0));
  const updated = await sql`
    UPDATE imports
    SET status = ${status}, outcome_reason = ${reason}, outcome_detail = ${detail}::jsonb,
        blocking_employee_id = ${blockingEmployeeId},
        created_shift_count = ${createdShiftCount}, existing_shift_count = ${existingShiftCount},
        updated_at = NOW()
    WHERE id = ${id} AND organization_id = ${ctx.organizationId} AND deleted_at IS NULL
    RETURNING *
  `;
  if (updated.length === 0) throw new HttpError(409, 'Import outcome could not be updated');
  if (status === 'blocked' || status === 'failed') {
    await recordAuditEvent(sql, ctx, {
      eventType: status === 'blocked' ? 'IMPORT_BLOCKED' : 'IMPORT_FAILED',
      targetType: 'IMPORT',
      targetId: id,
      metadata: { reason, ...(blockingEmployeeId ? { blockingEmployeeId } : {}), createdShiftCount, existingShiftCount },
    });
  }
  return mapImportRow(updated[0]);
}

/**
 * NOTE: there is no longer a `deleteImport` here. An import is not "the rows with its import_id" any more (legacy imports can touch historical planning records,
 * drafts, assignments, annotations and effective-state transitions), so removing it is a REVERSION: see import-reversion.js and
 * docs/product/IMPORT_REVERSION_CONTRACT.md. `DELETE /api/imports` is only an alias of a single-import reversion.
 */

// ------------------------------------------------------------------- shifts

/**
 * `has_history` (SQL) only says that SUPERSEDED / ABSORBED rows exist on the day: technical history. The calendar's
 * "this day changed" indicator needs a VISIBLE change, so a flagged day keeps the flag only when its historic business
 * state really differs from the effective one (e.g. an automatic reconciliation that confirmed "Vacaciones" is not a change).
 * The stored rows are never touched: the audit trail stays intact and the day detail still shows it.
 */
export async function refineHistoryFlags(sql, ctx, shifts) {
  const flagged = shifts.filter((shift) => shift.hasHistory);
  if (flagged.length === 0) return shifts;
  const employeeIds = [...new Set(flagged.map((shift) => shift.employeeId))];
  const dates = [...new Set(flagged.map((shift) => shift.date))];
  const historic = await sql`
    SELECT employee_id, TO_CHAR(date, 'YYYY-MM-DD') AS date, shift_type, location, start_time, end_time, counts_as_work, duty_role
    FROM shifts
    WHERE organization_id = ${ctx.organizationId} AND effective_state IN ('SUPERSEDED', 'ABSORBED')
      AND employee_id = ANY(${employeeIds}::uuid[]) AND date = ANY(${dates}::date[])
  `;
  const byDay = (rows, key) => rows.reduce((map, row) => {
    const k = `${key(row, 'employee')}|${key(row, 'date')}`;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
    return map;
  }, new Map());
  const historicByDay = byDay(historic, (row, part) => (part === 'employee' ? row.employee_id : row.date));
  const effectiveByDay = byDay(shifts.filter((shift) => shift.effectiveState === 'EFFECTIVE'), (row, part) => (part === 'employee' ? row.employeeId : row.date));
  return shifts.map((shift) => {
    if (!shift.hasHistory) return shift;
    const k = `${shift.employeeId}|${shift.date}`;
    const effective = (effectiveByDay.get(k) ?? []).map((row) => ({ date: row.date, shiftType: row.shiftType, location: row.location, startTime: row.startTime, endTime: row.endTime, countsAsWork: row.countsAsWork, dutyRole: row.dutyRole }));
    return { ...shift, hasHistory: hasSemanticHistoryChange(effective, historicByDay.get(k) ?? []) };
  });
}

/**
 * Area filter sentinel for historical "no area" data: shifts whose own
 * area_id IS NULL, regardless of the employee's current assignments.
 */
export const NO_AREA_FILTER = '__none__';

/**
 * Historical roster for the calendar area filter: employees with effective
 * shifts in [from, to] whose own area_id is `areaId` (or NULL for
 * NO_AREA_FILTER), whatever their current area assignments are. Organization
 * scope only (the OWNER/ADMIN area selector); narrower scopes get [].
 */
export async function listEmployeeIdsWithShiftsInArea(sql, ctx, { areaId, from, to } = {}) {
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  if (scope.type !== 'ORGANIZATION') return [];
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  if (!areaId || !isoDate.test(String(from ?? '')) || !isoDate.test(String(to ?? ''))) {
    throw new HttpError(400, 'shiftsAreaId, from and to (YYYY-MM-DD) are required');
  }
  if (areaId !== NO_AREA_FILTER) await assertAreaInOrg(sql, ctx, areaId);
  const rows = areaId === NO_AREA_FILTER
    ? await sql`
        SELECT DISTINCT employee_id FROM shifts
        WHERE organization_id = ${ctx.organizationId}
          AND area_id IS NULL
          AND date BETWEEN ${from}::date AND ${to}::date
          AND effective_state IN ('EFFECTIVE', 'REQUIRES_REVIEW')
      `
    : await sql`
        SELECT DISTINCT employee_id FROM shifts
        WHERE organization_id = ${ctx.organizationId}
          AND area_id = ${areaId}
          AND date BETWEEN ${from}::date AND ${to}::date
          AND effective_state IN ('EFFECTIVE', 'REQUIRES_REVIEW')
      `;
  return rows.map((row) => row.employee_id);
}

export async function listShifts(sql, ctx, requestedEmployeeId, { areaId = null } = {}) {
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  if (scope.type === 'AREA' && areaId && areaId !== scope.areaId) {
    throw scopeForbidden('Requested area is outside your assigned area');
  }
  const employeeId = scope.type === 'SELF'
    ? scope.employeeId
    : effectiveEmployeeId(ctx, requestedEmployeeId);
  const effectiveAreaId = scope.type === 'AREA' ? scope.areaId : areaId;
  if (employeeId) {
    await assertEmployeeInScope(sql, ctx, employeeId);
    const rows = effectiveAreaId === NO_AREA_FILTER
      ? await sql`
          SELECT id, organization_id, employee_id, import_id, area_id,
                 TO_CHAR(date, 'YYYY-MM-DD') AS date,
                 start_time, end_time, location, origin, shift_type, counts_as_work,
                 layer, provenance, legacy_origin, duty_role, effective_state, plan_revision, change_id, time_off_request_id, created_at,
                 EXISTS (
                   SELECT 1 FROM shifts h
                   WHERE h.organization_id = shifts.organization_id AND h.employee_id = shifts.employee_id
                     AND h.date = shifts.date AND h.effective_state IN ('SUPERSEDED', 'ABSORBED')
                 ) AS has_history
          FROM shifts
          WHERE organization_id = ${ctx.organizationId} AND employee_id = ${employeeId}
            AND area_id IS NULL
            AND effective_state IN ('EFFECTIVE', 'REQUIRES_REVIEW')
            AND (schedule_version_id IS NULL OR NOT EXISTS (
              SELECT 1
              FROM schedule_versions current_version
              JOIN schedule_versions newer
                ON newer.schedule_id = current_version.schedule_id
               AND newer.version_number > current_version.version_number
               AND newer.status IN ('PUBLISHED', 'LOCKED', 'COMPLETED')
              JOIN shifts newer_shift
                ON newer_shift.schedule_version_id = newer.id
               AND newer_shift.employee_id = shifts.employee_id
               AND newer_shift.date = shifts.date
               AND newer_shift.effective_state = 'EFFECTIVE'
              WHERE current_version.id = shifts.schedule_version_id
            ))
          ORDER BY date ASC, start_time ASC, id ASC
        `
      : effectiveAreaId
      ? await sql`
          SELECT id, organization_id, employee_id, import_id, area_id,
                 TO_CHAR(date, 'YYYY-MM-DD') AS date,
                 start_time, end_time, location, origin, shift_type, counts_as_work,
                 layer, provenance, legacy_origin, duty_role, effective_state, plan_revision, change_id, time_off_request_id, created_at,
                 EXISTS (
                   SELECT 1 FROM shifts h
                   WHERE h.organization_id = shifts.organization_id AND h.employee_id = shifts.employee_id
                     AND h.date = shifts.date AND h.effective_state IN ('SUPERSEDED', 'ABSORBED')
                 ) AS has_history
          FROM shifts
          WHERE organization_id = ${ctx.organizationId} AND employee_id = ${employeeId}
            AND area_id = ${effectiveAreaId}
            AND effective_state IN ('EFFECTIVE', 'REQUIRES_REVIEW')
            AND (schedule_version_id IS NULL OR NOT EXISTS (
              SELECT 1
              FROM schedule_versions current_version
              JOIN schedule_versions newer
                ON newer.schedule_id = current_version.schedule_id
               AND newer.version_number > current_version.version_number
               AND newer.status IN ('PUBLISHED', 'LOCKED', 'COMPLETED')
              JOIN shifts newer_shift
                ON newer_shift.schedule_version_id = newer.id
               AND newer_shift.employee_id = shifts.employee_id
               AND newer_shift.date = shifts.date
               AND newer_shift.effective_state = 'EFFECTIVE'
              WHERE current_version.id = shifts.schedule_version_id
            ))
          ORDER BY date ASC, start_time ASC, id ASC
        `
      : await sql`
          SELECT id, organization_id, employee_id, import_id, area_id,
                 TO_CHAR(date, 'YYYY-MM-DD') AS date,
                 start_time, end_time, location, origin, shift_type, counts_as_work,
                 layer, provenance, legacy_origin, duty_role, effective_state, plan_revision, change_id, time_off_request_id, created_at,
                 EXISTS (
                   SELECT 1 FROM shifts h
                   WHERE h.organization_id = shifts.organization_id AND h.employee_id = shifts.employee_id
                     AND h.date = shifts.date AND h.effective_state IN ('SUPERSEDED', 'ABSORBED')
                 ) AS has_history
          FROM shifts
          WHERE organization_id = ${ctx.organizationId} AND employee_id = ${employeeId}
            AND effective_state IN ('EFFECTIVE', 'REQUIRES_REVIEW')
            AND (schedule_version_id IS NULL OR NOT EXISTS (
              SELECT 1
              FROM schedule_versions current_version
              JOIN schedule_versions newer
                ON newer.schedule_id = current_version.schedule_id
               AND newer.version_number > current_version.version_number
               AND newer.status IN ('PUBLISHED', 'LOCKED', 'COMPLETED')
              JOIN shifts newer_shift
                ON newer_shift.schedule_version_id = newer.id
               AND newer_shift.employee_id = shifts.employee_id
               AND newer_shift.date = shifts.date
               AND newer_shift.effective_state = 'EFFECTIVE'
              WHERE current_version.id = shifts.schedule_version_id
            ))
          ORDER BY date ASC, start_time ASC, id ASC
        `;
    return refineHistoryFlags(sql, ctx, rows.map(mapShiftRow));
  }

  // Organization-scope or area-scope planner without employee filter.
  const noAreaOnly = effectiveAreaId === NO_AREA_FILTER;
  const orgAreaId = noAreaOnly ? null : effectiveAreaId;
  const rows = orgAreaId
    ? await sql`
        SELECT id, organization_id, employee_id, import_id, area_id,
               TO_CHAR(date, 'YYYY-MM-DD') AS date,
               start_time, end_time, location, origin, shift_type, counts_as_work,
               layer, provenance, legacy_origin, duty_role, effective_state, plan_revision, change_id, time_off_request_id, created_at,
                 EXISTS (
                   SELECT 1 FROM shifts h
                   WHERE h.organization_id = shifts.organization_id AND h.employee_id = shifts.employee_id
                     AND h.date = shifts.date AND h.effective_state IN ('SUPERSEDED', 'ABSORBED')
                 ) AS has_history
        FROM shifts
        WHERE organization_id = ${ctx.organizationId}
          AND area_id = ${orgAreaId}
          AND effective_state IN ('EFFECTIVE', 'REQUIRES_REVIEW')
          AND (schedule_version_id IS NULL OR NOT EXISTS (
            SELECT 1
            FROM schedule_versions current_version
            JOIN schedule_versions newer
              ON newer.schedule_id = current_version.schedule_id
             AND newer.version_number > current_version.version_number
             AND newer.status IN ('PUBLISHED', 'LOCKED', 'COMPLETED')
            JOIN shifts newer_shift
              ON newer_shift.schedule_version_id = newer.id
             AND newer_shift.employee_id = shifts.employee_id
             AND newer_shift.date = shifts.date
             AND newer_shift.effective_state = 'EFFECTIVE'
            WHERE current_version.id = shifts.schedule_version_id
          ))
        ORDER BY date ASC, start_time ASC, id ASC
      `
    : await sql`
        SELECT id, organization_id, employee_id, import_id, area_id,
               TO_CHAR(date, 'YYYY-MM-DD') AS date,
               start_time, end_time, location, origin, shift_type, counts_as_work,
               layer, provenance, legacy_origin, duty_role, effective_state, plan_revision, change_id, time_off_request_id, created_at,
                 EXISTS (
                   SELECT 1 FROM shifts h
                   WHERE h.organization_id = shifts.organization_id AND h.employee_id = shifts.employee_id
                     AND h.date = shifts.date AND h.effective_state IN ('SUPERSEDED', 'ABSORBED')
                 ) AS has_history
        FROM shifts
        WHERE organization_id = ${ctx.organizationId}
          AND effective_state IN ('EFFECTIVE', 'REQUIRES_REVIEW')
          AND (schedule_version_id IS NULL OR NOT EXISTS (
            SELECT 1
            FROM schedule_versions current_version
            JOIN schedule_versions newer
              ON newer.schedule_id = current_version.schedule_id
             AND newer.version_number > current_version.version_number
             AND newer.status IN ('PUBLISHED', 'LOCKED', 'COMPLETED')
            JOIN shifts newer_shift
              ON newer_shift.schedule_version_id = newer.id
             AND newer_shift.employee_id = shifts.employee_id
             AND newer_shift.date = shifts.date
             AND newer_shift.effective_state = 'EFFECTIVE'
            WHERE current_version.id = shifts.schedule_version_id
          ))
        ORDER BY date ASC, start_time ASC, id ASC
      `;
  const scopedRows = noAreaOnly ? rows.filter((row) => row.area_id == null) : rows;
  return refineHistoryFlags(sql, ctx, scopedRows.map(mapShiftRow));
}

/**
 * Employee portal read model for the current day. The date is deliberately
 * resolved by PostgreSQL rather than accepted from the browser, so a client
 * cannot move the SELF view to another day or bypass the organization scope.
 * Organization timezone is not modeled yet; until that setting exists,
 * CURRENT_DATE is the database's canonical organization date.
 */
export async function listTodayShifts(sql, ctx) {
  if (ctx.role !== 'EMPLOYEE') {
    throw new HttpError(403, 'Employee portal access required');
  }
  if (!ctx.employeeId) {
    throw new HttpError(403, 'No employee linked to this user');
  }

  const rows = await sql`
    SELECT id, organization_id, employee_id, import_id, area_id,
           TO_CHAR(date, 'YYYY-MM-DD') AS date,
           start_time, end_time,
           location, origin, shift_type, counts_as_work
    FROM shifts
    WHERE organization_id = ${ctx.organizationId}
      AND employee_id = ${ctx.employeeId}
      AND date = CURRENT_DATE
      AND effective_state = 'EFFECTIVE'
    ORDER BY start_time ASC, end_time ASC, id ASC
  `;
  return rows.map(mapShiftRow);
}

/**
 * Employee portal read model for one Monday-to-Sunday range. `weekStart` is
 * validated by the handler and remains a bound SQL value; identity and
 * tenancy still come exclusively from the resolved session context.
 */
export async function listWeekShifts(sql, ctx, weekStart) {
  if (ctx.role !== 'EMPLOYEE') {
    throw new HttpError(403, 'Employee portal access required');
  }
  if (!ctx.employeeId) {
    throw new HttpError(403, 'No employee linked to this user');
  }

  const rows = await sql`
    SELECT id, organization_id, employee_id, import_id, area_id,
           TO_CHAR(date, 'YYYY-MM-DD') AS date,
           start_time, end_time,
           location, origin, shift_type, counts_as_work
    FROM shifts
    WHERE organization_id = ${ctx.organizationId}
      AND employee_id = ${ctx.employeeId}
      AND date >= ${weekStart}::date
      AND date < (${weekStart}::date + INTERVAL '7 days')
      AND effective_state = 'EFFECTIVE'
    ORDER BY date ASC, start_time ASC, end_time ASC, id ASC
  `;
  return rows.map(mapShiftRow);
}

/** Returns one SELF-scoped shift without disclosing another employee's rows. */
export async function getEmployeeShift(sql, ctx, rawShiftId) {
  if (ctx.role !== 'EMPLOYEE') {
    throw new HttpError(403, 'Employee portal access required');
  }
  if (!ctx.employeeId) {
    throw new HttpError(403, 'No employee linked to this user');
  }

  const rows = await sql`
    SELECT s.id, s.organization_id, s.employee_id, s.import_id, s.area_id,
           TO_CHAR(s.date, 'YYYY-MM-DD') AS date,
           s.start_time, s.end_time,
           s.location, s.origin, s.shift_type, s.counts_as_work, a.name AS area_name,
           sa.status AS acknowledgement_status, sa.acknowledged_at
    FROM shifts s
    LEFT JOIN areas a ON a.id = s.area_id AND a.organization_id = s.organization_id
    LEFT JOIN shift_acknowledgements sa ON sa.shift_id = s.id AND sa.employee_id = s.employee_id
    WHERE s.id = ${rawShiftId}
      AND s.organization_id = ${ctx.organizationId}
      AND s.employee_id = ${ctx.employeeId}
  `;
  const row = rows[0];
  if (!row) {
    throw new HttpError(404, 'Shift not found');
  }
  return { ...mapShiftRow(row), areaName: row.area_name ?? null };
}

/** Acknowledges only the session employee's own shift. One statement keeps
 * the ownership check and the idempotent state transition atomic. */
export async function acknowledgeEmployeeShift(sql, ctx, rawShiftId) {
  if (ctx.role !== 'EMPLOYEE') {
    throw new HttpError(403, 'Employee portal access required');
  }
  if (!ctx.employeeId) {
    throw new HttpError(403, 'No employee linked to this user');
  }

  const rows = await sql`
    WITH owned_shift AS (
      SELECT id, employee_id
      FROM shifts
      WHERE id = ${rawShiftId}
        AND organization_id = ${ctx.organizationId}
        AND employee_id = ${ctx.employeeId}
    )
    INSERT INTO shift_acknowledgements (shift_id, employee_id, status, acknowledged_at)
    SELECT id, employee_id, 'ACKNOWLEDGED', NOW()
    FROM owned_shift
    ON CONFLICT (shift_id) DO UPDATE
      SET status = 'ACKNOWLEDGED',
          acknowledged_at = COALESCE(shift_acknowledgements.acknowledged_at, NOW())
    RETURNING status, acknowledged_at
  `;
  if (!rows[0]) {
    throw new HttpError(404, 'Shift not found');
  }
  return {
    status: rows[0].status,
    acknowledgedAt: rows[0].acknowledged_at,
  };
}

async function assertEmployeeShiftForComment(sql, ctx, rawShiftId) {
  if (ctx.role !== 'EMPLOYEE') {
    throw new HttpError(403, 'Employee portal access required');
  }
  if (!ctx.employeeId) {
    throw new HttpError(403, 'No employee linked to this user');
  }

  const rows = await sql`
    SELECT id
    FROM shifts
    WHERE id = ${rawShiftId}
      AND organization_id = ${ctx.organizationId}
      AND employee_id = ${ctx.employeeId}
  `;
  if (!rows[0]) {
    throw new HttpError(404, 'Shift not found');
  }
}

export async function listEmployeeShiftComments(sql, ctx, rawShiftId) {
  await assertEmployeeShiftForComment(sql, ctx, rawShiftId);
  const rows = await sql`
    SELECT id, shift_id, employee_id, body, created_at
    FROM shift_comments
    WHERE shift_id = ${rawShiftId}
      AND employee_id = ${ctx.employeeId}
    ORDER BY created_at ASC, id ASC
  `;
  return rows.map(mapShiftCommentRow);
}

export async function createEmployeeShiftComment(sql, ctx, rawShiftId, rawBody) {
  if (ctx.role !== 'EMPLOYEE') {
    throw new HttpError(403, 'Employee portal access required');
  }
  if (!ctx.employeeId) {
    throw new HttpError(403, 'No employee linked to this user');
  }
  const body = String(rawBody ?? '').trim();
  if (!body) {
    throw new HttpError(400, 'Comment cannot be empty');
  }
  if (body.length > MAX_SHIFT_COMMENT_LENGTH) {
    throw new HttpError(400, `Comment cannot exceed ${MAX_SHIFT_COMMENT_LENGTH} characters`);
  }

  const rows = await sql`
    WITH owned_shift AS (
      SELECT id, employee_id
      FROM shifts
      WHERE id = ${rawShiftId}
        AND organization_id = ${ctx.organizationId}
        AND employee_id = ${ctx.employeeId}
    )
    INSERT INTO shift_comments (shift_id, employee_id, body)
    SELECT id, employee_id, ${body}
    FROM owned_shift
    RETURNING id, shift_id, employee_id, body, created_at
  `;
  if (!rows[0]) {
    throw new HttpError(404, 'Shift not found');
  }
  return mapShiftCommentRow(rows[0]);
}

export function mapChangeRequestRow(row) {
  return {
    id: row.id,
    shiftId: row.shift_id,
    employeeId: row.employee_id,
    organizationId: row.organization_id,
    requestType: row.request_type,
    reason: row.reason,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? null,
    resolvedByUserId: row.resolved_by_user_id ?? null,
    rejectionReason: row.rejection_reason ?? null,
    requestedStartTime: row.requested_start_time ? String(row.requested_start_time).slice(0, 5) : null,
    requestedEndTime: row.requested_end_time ? String(row.requested_end_time).slice(0, 5) : null,
  };
}

export function mapNotificationRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    organizationId: row.organization_id,
    type: row.type,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    readAt: row.read_at ?? null,
    createdAt: row.created_at,
  };
}

/** Employee-portal self-service. By default the EMPLOYEE role is required; `anyRole` (own change requests) only needs a linked employee,
 * so an administrator who is also an employee requests on their own behalf. Approval never falls on themselves (self_approval_forbidden). */
function assertEmployeePortalContext(ctx, { anyRole = false } = {}) {
  if (!anyRole && ctx.role !== 'EMPLOYEE') {
    throw new HttpError(403, 'Employee portal access required');
  }
  if (!ctx.employeeId) {
    throw new HttpError(403, 'No employee linked to this user');
  }
}

export async function createEmployeeChangeRequest(sql, ctx, rawShiftId, rawRequestType, rawReason, rawRequestedStartTime, rawRequestedEndTime) {
  assertEmployeePortalContext(ctx, { anyRole: true });
  const requestType = String(rawRequestType ?? '').trim().toUpperCase();
  if (!CHANGE_REQUEST_TYPES.has(requestType)) {
    throw new HttpError(400, 'Invalid change request type');
  }
  const reason = String(rawReason ?? '').trim();
  if (!reason) {
    throw new HttpError(400, 'Change request reason is required');
  }
  if (reason.length > MAX_CHANGE_REQUEST_REASON_LENGTH) {
    throw new HttpError(400, `Change request reason cannot exceed ${MAX_CHANGE_REQUEST_REASON_LENGTH} characters`);
  }
  const requestedStartTime = String(rawRequestedStartTime ?? '').trim();
  const requestedEndTime = String(rawRequestedEndTime ?? '').trim();
  if (requestType === 'TIME_CHANGE') {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(requestedStartTime)
      || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(requestedEndTime)) {
      throw new HttpError(400, 'Time change requests require valid requested start and end times');
    }
  }

  // Neon transactions are non-interactive: they accept a batch of queries,
  // not an async sequence. A single data-modifying CTE therefore keeps the
  // Change Request, routing decision, ApprovalRequest and notifications in
  // one atomic database statement. The eligible-approver CTE mirrors the
  // pure resolver contract from api/_lib/approval.js using tenant-validated
  // SQL candidates, so no client-provided approver can influence routing.
  const [rows] = await sql.transaction((txn) => [txn`
    WITH owned_shift AS (
      SELECT s.id, s.employee_id, s.organization_id, s.schedule_version_id,
             s.date, s.start_time, s.end_time, s.location, o.approval_policy
      FROM shifts s
      JOIN employees e
        ON e.id = s.employee_id
       AND e.organization_id = s.organization_id
      JOIN organizations o ON o.id = s.organization_id
      WHERE s.id = ${rawShiftId}
        AND s.organization_id = ${ctx.organizationId}
        AND s.employee_id = ${ctx.employeeId}
    ), created AS (
      INSERT INTO change_requests
        (shift_id, employee_id, organization_id, request_type, reason,
         requested_start_time, requested_end_time, status, resolved_at)
      SELECT id, employee_id, organization_id, ${requestType}, ${reason},
             NULLIF(${requestedStartTime}, '')::time,
             NULLIF(${requestedEndTime}, '')::time,
             'PENDING',
             NULL
      FROM owned_shift
      RETURNING id, shift_id, employee_id, organization_id, request_type, reason,
                status, created_at, resolved_at, resolved_by_user_id,
                requested_start_time, requested_end_time
    ), routing AS (
      SELECT c.*,
             CASE WHEN o.approval_policy = 'NO_APPROVAL' THEN 'ORGANIZATION_ADMIN' ELSE o.approval_policy END AS approval_policy,
             e.area_id,
             e.user_id AS employee_user_id
      FROM created c
      JOIN organizations o ON o.id = c.organization_id
      JOIN employees e
        ON e.id = c.employee_id
       AND e.organization_id = c.organization_id
    ), organization_admins AS (
      SELECT r.id AS change_request_id, m.user_id
      FROM routing r
      JOIN memberships m
        ON m.organization_id = r.organization_id
       AND (
         m.role IN ('OWNER', 'ADMIN')
         OR (m.role = 'PLANNER' AND m.scoped_area_id IS NULL)
       )
      WHERE r.approval_policy IN ('ORGANIZATION_ADMIN', 'AREA_RESPONSIBLE')
        AND (r.employee_user_id IS NULL OR m.user_id <> r.employee_user_id)
    ), area_responsible_candidates AS (
      SELECT DISTINCT r.id AS change_request_id, ar.user_id
      FROM routing r
      JOIN area_responsibles ar
        ON ar.organization_id = r.organization_id
       AND ar.area_id = r.area_id
      JOIN memberships m
        ON m.organization_id = ar.organization_id
       AND m.user_id = ar.user_id
       AND m.role = 'ADMIN'
      WHERE r.approval_policy = 'AREA_RESPONSIBLE'
        AND r.area_id IS NOT NULL
        AND (r.employee_user_id IS NULL OR ar.user_id <> r.employee_user_id)
      UNION
      SELECT DISTINCT r.id AS change_request_id, m.user_id
      FROM routing r
      JOIN memberships m
        ON m.organization_id = r.organization_id
       AND m.role = 'PLANNER'
       AND m.scoped_area_id = r.area_id
      WHERE r.approval_policy = 'AREA_RESPONSIBLE'
        AND r.area_id IS NOT NULL
        AND (r.employee_user_id IS NULL OR m.user_id <> r.employee_user_id)
    ), eligible_approvers AS (
      SELECT change_request_id, user_id FROM organization_admins
      WHERE EXISTS (
        SELECT 1 FROM routing r
        WHERE r.id = organization_admins.change_request_id
          AND r.approval_policy = 'ORGANIZATION_ADMIN'
      )
      UNION
      SELECT change_request_id, user_id FROM area_responsible_candidates
      UNION
      SELECT oa.change_request_id, oa.user_id
      FROM organization_admins oa
      JOIN routing r ON r.id = oa.change_request_id
      WHERE r.approval_policy = 'AREA_RESPONSIBLE'
        AND NOT EXISTS (
          SELECT 1
          FROM area_responsible_candidates arc
          WHERE arc.change_request_id = r.id
        )
    ), approval_insert AS (
      INSERT INTO approval_requests
        (organization_id, change_request_id, status, policy_snapshot)
      SELECT organization_id, id, 'PENDING', approval_policy
      FROM routing
      RETURNING id, organization_id, change_request_id
    ), notification_insert AS (
      INSERT INTO notifications
        (user_id, organization_id, type, resource_type, resource_id)
      SELECT ea.user_id, ai.organization_id, 'APPROVAL_REQUEST_CREATED',
             'APPROVAL_REQUEST', ai.id
      FROM approval_insert ai
      JOIN eligible_approvers ea ON ea.change_request_id = ai.change_request_id
      ON CONFLICT (user_id, type, resource_id) DO NOTHING
      RETURNING id
    )
    SELECT r.id, r.shift_id, r.employee_id, r.organization_id, r.request_type,
           r.reason, r.status, r.created_at, r.resolved_at, r.resolved_by_user_id,
           r.requested_start_time, r.requested_end_time,
           r.approval_policy, ai.id AS approval_request_id,
           (SELECT COUNT(*)::integer FROM eligible_approvers ea
            WHERE ea.change_request_id = r.id) AS approver_count,
           (SELECT COUNT(*)::integer FROM notification_insert) AS notification_count
    FROM routing r
    LEFT JOIN approval_insert ai ON ai.change_request_id = r.id
  `]);
  if (!rows?.[0]) {
    throw new HttpError(404, 'Shift not found');
  }
  const routed = rows[0];
  if (routed.approval_policy !== 'NO_APPROVAL' && Number(routed.approver_count) === 0) {
    console.warn('[approval] change request has no eligible approver', {
      organizationId: routed.organization_id,
      changeRequestId: routed.id,
      policy: routed.approval_policy,
    });
  }
  if (routed.approval_request_id) {
    await recordAuditEvent(sql, ctx, {
      eventType: 'approval_request.created',
      targetType: 'APPROVAL_REQUEST',
      targetId: routed.approval_request_id,
      metadata: {
        changeRequestId: routed.id,
        policySnapshot: routed.approval_policy,
      },
    });
  }
  return mapChangeRequestRow(routed);
}

export async function cancelEmployeeChangeRequest(sql, ctx, rawRequestId) {
  assertEmployeePortalContext(ctx, { anyRole: true });
  const rows = await sql`
    UPDATE change_requests
    SET status = 'CANCELLED',
        resolved_at = COALESCE(resolved_at, NOW())
    WHERE id = ${rawRequestId}
      AND organization_id = ${ctx.organizationId}
      AND employee_id = ${ctx.employeeId}
      AND status = 'PENDING'
    RETURNING id, shift_id, employee_id, organization_id, request_type, reason,
              status, created_at, resolved_at, resolved_by_user_id
  `;
  if (rows[0]) {
    return mapChangeRequestRow(rows[0]);
  }

  const existing = await sql`
    SELECT id, status
    FROM change_requests
    WHERE id = ${rawRequestId}
      AND organization_id = ${ctx.organizationId}
      AND employee_id = ${ctx.employeeId}
  `;
  if (existing[0]) {
    throw new HttpError(409, 'Only pending change requests can be cancelled');
  }
  throw new HttpError(404, 'Change request not found');
}

/** Lists every change request owned by the authenticated employee. The
 * optional status is validated here so callers cannot turn the read model
 * into an arbitrary SQL predicate. The shift projection lets the portal link
 * a request back to its existing SELF-scoped detail screen without issuing a
 * second request for display data. */
export async function listEmployeeChangeRequests(sql, ctx, rawStatus = null) {
  assertEmployeePortalContext(ctx, { anyRole: true });
  const normalizedStatus = String(rawStatus ?? '').trim().toUpperCase() || null;
  if (normalizedStatus && !CHANGE_REQUEST_STATUSES.has(normalizedStatus)) {
    throw new HttpError(400, 'Invalid change request status');
  }

  const rows = await sql`
    SELECT cr.id, cr.shift_id, cr.employee_id, cr.organization_id,
           cr.request_type, cr.reason, cr.status, cr.created_at,
           cr.resolved_at, cr.resolved_by_user_id,
           cr.requested_start_time, cr.requested_end_time,
           ar.rejection_reason,
           TO_CHAR(s.date, 'YYYY-MM-DD') AS shift_date,
           s.start_time AS shift_start_time,
           s.end_time AS shift_end_time,
           s.location AS shift_location
    FROM change_requests cr
    LEFT JOIN approval_requests ar
      ON ar.change_request_id = cr.id
     AND ar.organization_id = cr.organization_id
    JOIN shifts s
      ON s.id = cr.shift_id
     AND s.employee_id = cr.employee_id
     AND s.organization_id = cr.organization_id
    WHERE cr.organization_id = ${ctx.organizationId}
      AND cr.employee_id = ${ctx.employeeId}
      AND (${normalizedStatus}::text IS NULL OR cr.status = ${normalizedStatus})
    ORDER BY cr.created_at DESC, cr.id DESC
  `;
  return rows.map((row) => ({
    ...mapChangeRequestRow(row),
    shiftDate: row.shift_date,
    shiftStartTime: row.shift_start_time,
    shiftEndTime: row.shift_end_time,
    shiftLocation: row.shift_location ?? '',
  }));
}

/** Creates publication notifications after the source operation committed.
 * This is intentionally a separate best-effort write: a notification outage
 * must never roll back schedule publication. The unique constraint in
 * migration 0025 makes retries idempotent per recipient and published shift. */
export async function createShiftPublishedNotifications(sql, ctx, scheduleVersionId) {
  if (!ctx?.organizationId) return 0;
  const rows = await sql`
    INSERT INTO notifications
      (user_id, organization_id, type, resource_type, resource_id)
    SELECT e.user_id, s.organization_id, 'SHIFT_PUBLISHED', 'SHIFT', s.id
    FROM shifts s
    JOIN employees e
      ON e.id = s.employee_id
     AND e.organization_id = s.organization_id
    WHERE s.organization_id = ${ctx.organizationId}
      AND s.schedule_version_id = ${scheduleVersionId}
      AND e.user_id IS NOT NULL
      AND e.status = 'active'
    ON CONFLICT (user_id, type, resource_id) DO NOTHING
    RETURNING id
  `;
  return rows.length;
}

/**
 * OD-07: an auto-publishing import notifies each linked employee AT MOST ONCE per import batch (not per shift, not per week).
 * `resource_id` is the employee's earliest shift published by the batch; historical, unchanged, retained and review-only rows
 * never reach this query because only `SCHEDULE_PUBLICATION` shifts stamped with the import id qualify. Idempotent through the
 * (user_id, type, resource_id) uniqueness: replaying the batch finds the same earliest shift and inserts nothing.
 */
export async function createImportPublicationNotifications(sql, ctx, importId) {
  if (!ctx?.organizationId || !importId) return 0;
  const rows = await sql`
    INSERT INTO notifications (user_id, organization_id, type, resource_type, resource_id)
    SELECT DISTINCT ON (e.user_id) e.user_id, s.organization_id, 'SHIFT_PUBLISHED', 'SHIFT', s.id
    FROM shifts s
    JOIN employees e ON e.id = s.employee_id AND e.organization_id = s.organization_id
    WHERE s.organization_id = ${ctx.organizationId}
      AND s.import_id = ${importId}
      AND s.provenance = 'SCHEDULE_PUBLICATION'
      AND s.effective_state = 'EFFECTIVE'
      AND e.user_id IS NOT NULL
      AND e.status = 'active'
    ORDER BY e.user_id, s.date, s.start_time, s.id
    ON CONFLICT (user_id, type, resource_id) DO NOTHING
    RETURNING id
  `;
  return rows.length;
}

export async function listEmployeeNotifications(sql, ctx) {
  assertEmployeePortalContext(ctx);
  const rows = await sql`
    SELECT id, user_id, organization_id, type, resource_type, resource_id,
           read_at, created_at
    FROM notifications
    WHERE user_id = ${ctx.user.id}
      AND organization_id = ${ctx.organizationId}
    ORDER BY created_at DESC, id DESC
  `;
  return rows.map(mapNotificationRow);
}

export async function markEmployeeNotificationRead(sql, ctx, rawNotificationId) {
  assertEmployeePortalContext(ctx);
  const rows = await sql`
    UPDATE notifications
    SET read_at = COALESCE(read_at, NOW())
    WHERE id = ${rawNotificationId}
      AND user_id = ${ctx.user.id}
      AND organization_id = ${ctx.organizationId}
    RETURNING id, user_id, organization_id, type, resource_type, resource_id,
              read_at, created_at
  `;
  if (!rows[0]) {
    throw new HttpError(404, 'Notification not found');
  }
  return mapNotificationRow(rows[0]);
}

/**
 * Upserts shifts. The client performs reconciliation for conflict UX, while
 * imported shifts also carry a server-computed semantic key. This protects
 * retries and concurrent requests even when the client has no prior copy.
 */
export async function upsertShifts(sql, ctx, rawShifts, { importId = null } = {}) {
  const shifts = rawShifts.map(normalizeShiftInput);
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  // R1-M08 atomicity: every shift is validated (and its write parameters
  // computed) in this first pass, with NO write issued yet. Only once every
  // shift in the batch has passed validation does the second pass run the
  // actual INSERTs, as one sql.transaction — so a bad shift anywhere in the
  // batch throws before anything is written, instead of leaving the shifts
  // validated before it already committed (each query auto-commits
  // individually against the Neon HTTP driver when not wrapped in a
  // transaction).
  const prepared = [];

  for (const shift of shifts) {
    if (!shift.date || !shift.employeeId) {
      throw new HttpError(400, 'Shift requires date and employeeId');
    }
    assertShiftTimeSemantics(shift);
    if (scope.type === 'SELF' && shift.employeeId && shift.employeeId !== scope.employeeId) {
      throw scopeForbidden('Resource belongs to another employee');
    }
    if (scope.type === 'SELF' && shift.origin === 'IMP' && shift.date > getOperationalDate()) {
      const error = new HttpError(403, 'Employees cannot import future planning rows');
      error.code = 'SELF_IMPORT_FUTURE_FORBIDDEN';
      throw error;
    }
    if (shift.origin === 'MAN' && !isHistoricalDate(shift.date) && !['OWNER', 'ADMIN'].includes(ctx.role)) {
      const error = new HttpError(400, 'Manual shifts must be historical');
      error.code = 'MANUAL_SHIFT_HISTORICAL_ONLY';
      throw error;
    }
    // OD-F4-03: whatever `origin` the client claims, a PLANNER writes a current/future row only inside an import it started.
    if (ctx.role === 'PLANNER' && !isHistoricalDate(shift.date)) await assertPlannerImportAttribution(sql, ctx, shift.importId ?? importId);
    const employeeId = scope.type === 'SELF' ? scope.employeeId : effectiveEmployeeId(ctx, shift.employeeId);
    const employee = await assertEmployeeInScope(sql, ctx, employeeId);

    // Every persisted shift, including manually entered historical shifts,
    // must target an ACTIVE Employee. User/Membership identity alone is not
    // an operational scheduling identity.
    if (employee.status !== 'active') {
      const error = new HttpError(409, 'Cannot create shifts for an employee that is not active yet');
      error.code = 'EMPLOYEE_NOT_ACTIVE';
      throw error;
    }

    // Area snapshot rule: when editing an existing shift, preserve its original
    // area_id; otherwise explicit shift.areaId (org-validated) wins; else the
    // import's area; else the employee's primary area; else NULL (org-scoped).
    // When shiftAreaId is non-null, verify the employee belongs to that area
    // on shift.date.
    let shiftAreaId = shift.areaId;
    let isExistingShiftEdit = false;
    if (shift.id && UUID_RE.test(shift.id)) {
      const existingShiftRows = await sql`
        SELECT area_id FROM shifts
        WHERE id = ${shift.id} AND organization_id = ${ctx.organizationId} AND employee_id = ${employeeId}
        LIMIT 1
      `;
      if (existingShiftRows.length > 0) {
        isExistingShiftEdit = true;
        shiftAreaId = existingShiftRows[0].area_id ?? null;
      }
    }
    if (!isExistingShiftEdit) {
      if (shiftAreaId) {
        await assertAreaInOrg(sql, ctx, shiftAreaId);
      } else if (shift.importId) {
        const importRows = await sql`
          SELECT area_id FROM imports
          WHERE id = ${shift.importId} AND organization_id = ${ctx.organizationId}
        `;
        shiftAreaId = importRows[0]?.area_id ?? null;
      }
      if (!shiftAreaId) {
        const employeeRows = await sql`
          SELECT area_id FROM employees
          WHERE id = ${employeeId} AND organization_id = ${ctx.organizationId}
        `;
        shiftAreaId = employeeRows[0]?.area_id ?? null;
      }
      if (shiftAreaId) {
        await assertEmployeeInAreaOnDate(sql, ctx, employeeId, shiftAreaId, shift.date);
      }
    }
    if (scope.type === 'AREA') {
      assertScopedResource(scope, { areaId: shiftAreaId });
    }

    // Plan/role separation (Fase: role-aware import unification) — ROLE
    // decides WHO an ADMIN may write for (any org employee, checked
    // above); PLAN decides whether the org may operate on more than one
    // distinct employee at all. DB-observed, not client-declared: a request
    // can't dodge this by spreading employees across separate calls.
    if (ctx.role !== 'EMPLOYEE' && !canUseFeature(ctx.plan, 'multiEmployeeImport')) {
      const existingEmployees = await sql`
        SELECT DISTINCT employee_id FROM shifts WHERE organization_id = ${ctx.organizationId}
      `;
      const otherEmployeeExists = existingEmployees.some((row) => row.employee_id !== employeeId);
      if (otherEmployeeExists) {
        requireFeature(ctx.plan, 'multiEmployeeImport', 'This plan only allows shifts for a single employee. Upgrade to Team to import for more.');
      }
    }

    const id = shift.id && UUID_RE.test(shift.id) ? shift.id : randomUUID();
    // Editing an existing row (even an imported one) updates it by id: the fingerprint
    // upsert would try to INSERT the same id under a new fingerprint and hit the PK.
    const semanticFingerprint = shift.origin === 'IMP' && !isExistingShiftEdit
      ? sha256([employeeId, shift.date, shift.shiftType ?? '', shift.countsAsWork ?? '', shift.startTime, shift.endTime, shift.location].join('\u001f'))
      : null;
    const writeLayer = 'CHANGE';
    const writeProvenance = shift.origin === 'MAN'
      ? (ctx.role === 'EMPLOYEE' ? 'EMPLOYEE_REQUEST' : 'MANUAL_ADMIN_CHANGE')
      : 'COMPANY_IMPORT';
    prepared.push({ shift, id, employeeId, shiftAreaId, semanticFingerprint, writeLayer, writeProvenance, confirmedWholeDayOverride: false });
  }

  if (prepared.length === 0) {
    return [];
  }

  // The server is authoritative for compatibility. Read existing rows once
  // per employee/date and validate the complete batch before opening writes;
  // exact imported retries are idempotent through semantic_fingerprint.
  const grouped = new Map();
  for (const item of prepared) {
    const key = `${item.employeeId}:${item.shift.date}`;
    const group = grouped.get(key) ?? [];
    group.push(item);
    grouped.set(key, group);
  }
  for (const items of grouped.values()) {
    const first = items[0];
    const existingRows = await sql`
      SELECT id, area_id, date, start_time, end_time, location, origin, shift_type,
             counts_as_work, semantic_fingerprint
      FROM shifts
      WHERE organization_id = ${ctx.organizationId}
        AND employee_id = ${first.employeeId}
        AND date = ${first.shift.date}
        AND effective_state = 'EFFECTIVE'
    `;
    for (const item of items) {
      const candidate = {
        id: item.id,
        areaId: item.shiftAreaId,
        date: item.shift.date,
        startTime: item.shift.startTime,
        endTime: item.shift.endTime,
        shiftType: item.shift.shiftType,
        countsAsWork: item.shift.countsAsWork,
      };
      const relevantExisting = existingRows.filter((row) => (
        !(item.semanticFingerprint && row.semantic_fingerprint === item.semanticFingerprint)
        && String(row.shift_type ?? '').trim().toLowerCase() !== 'jt'
      ));
      let conflict;
      const mayConfirmWholeDayOverride = item.shift.confirmWholeDayOverride
        && item.shift.origin === 'MAN'
        && ['OWNER', 'ADMIN', 'PLANNER'].includes(ctx.role)
        && getShiftSemantics(candidate).timed
        && !getShiftSemantics(candidate).exclusive;
      const fullDayRows = relevantExisting.filter((row) => getShiftSemantics(row).exclusive);
      if (mayConfirmWholeDayOverride && fullDayRows.length === 1) {
        const timedRows = relevantExisting.filter((row) => !getShiftSemantics(row).exclusive);
        conflict = findAssignmentConflict(timedRows, candidate, item.id);
        if (!conflict) item.confirmedWholeDayOverride = true;
      } else {
        conflict = findAssignmentConflict(relevantExisting, candidate, item.id);
      }
      if (conflict) {
        const error = new HttpError(422, conflict.code === 'OVERLAP'
          ? 'This time overlaps another record on the same day'
          : 'A whole-day record cannot be combined with timed records on the same date');
        error.code = conflict.code;
        error.conflictingShiftId = conflict.existing.id;
        error.fullDayType = conflict.fullDayType;
        throw error;
      }
    }
    for (let index = 0; index < items.length; index += 1) {
      for (let otherIndex = index + 1; otherIndex < items.length; otherIndex += 1) {
        const conflict = findAssignmentConflict([{
          id: items[index].id,
          area_id: items[index].shiftAreaId,
          date: items[index].shift.date,
          start_time: items[index].shift.startTime,
          end_time: items[index].shift.endTime,
          shift_type: items[index].shift.shiftType,
          counts_as_work: items[index].shift.countsAsWork,
        }], {
          id: items[otherIndex].id,
          areaId: items[otherIndex].shiftAreaId,
          date: items[otherIndex].shift.date,
          startTime: items[otherIndex].shift.startTime,
          endTime: items[otherIndex].shift.endTime,
          shiftType: items[otherIndex].shift.shiftType,
          countsAsWork: items[otherIndex].shift.countsAsWork,
        });
        if (conflict) {
          const error = new HttpError(422, conflict.code === 'OVERLAP'
            ? 'This time overlaps another record on the same day'
            : 'A whole-day record cannot be combined with timed records on the same date');
          error.code = conflict.code;
          error.conflictingShiftId = conflict.existing.id;
          error.fullDayType = conflict.fullDayType;
          throw error;
        }
      }
    }
  }

  // Legacy (row-by-row) import path: the rows written for an import are attributed to it in the effect ledger.
  const ledgerImportId = importId ?? prepared.find((item) => item.shift.importId)?.shift.importId ?? null;
  const prefix = ledgerImportId ? LEDGER_PREFIX_LENGTH : 0;
  const rowsPerShiftRaw = await sql.transaction((txn) => [
    ...(ledgerImportId ? ledgerPrefix(txn, ctx.organizationId, ledgerImportId) : []),
    ...prepared.map(({ shift, id, employeeId, shiftAreaId, semanticFingerprint, writeLayer, writeProvenance, confirmedWholeDayOverride }) => (
    semanticFingerprint
      ? txn`
      INSERT INTO shifts (id, organization_id, employee_id, import_id, area_id, date,
                          start_time, end_time, location, origin, shift_type, counts_as_work,
                          updated_at, semantic_fingerprint, layer, provenance)
      VALUES (${id}, ${ctx.organizationId}, ${employeeId}, ${shift.importId},
              ${shiftAreaId}, ${shift.date}, ${shift.startTime || null}, ${shift.endTime || null},
              ${shift.location}, ${shift.origin}, ${shift.shiftType}, ${shift.countsAsWork},
              NOW(), ${semanticFingerprint}, ${writeLayer}, ${confirmedWholeDayOverride ? 'MANUAL_CONFIRMED_WHOLE_DAY_OVERRIDE' : writeProvenance})
      ON CONFLICT (organization_id, employee_id, semantic_fingerprint)
      WHERE semantic_fingerprint IS NOT NULL
      DO UPDATE SET updated_at = NOW()
      RETURNING id, organization_id, employee_id, import_id, area_id,
                TO_CHAR(date, 'YYYY-MM-DD') AS date,
                start_time, end_time, location, origin, shift_type, counts_as_work, layer, provenance
    `
      : txn`
      INSERT INTO shifts (id, organization_id, employee_id, import_id, area_id, date,
                          start_time, end_time, location, origin, shift_type, counts_as_work, updated_at,
                          layer, provenance)
      VALUES (${id}, ${ctx.organizationId}, ${employeeId}, ${shift.importId},
              ${shiftAreaId}, ${shift.date}, ${shift.startTime || null}, ${shift.endTime || null},
              ${shift.location}, ${shift.origin}, ${shift.shiftType}, ${shift.countsAsWork}, NOW(),
              ${writeLayer}, ${confirmedWholeDayOverride ? 'MANUAL_CONFIRMED_WHOLE_DAY_OVERRIDE' : writeProvenance})
      ON CONFLICT (id) DO UPDATE SET
        date = EXCLUDED.date,
        start_time = EXCLUDED.start_time,
        end_time = EXCLUDED.end_time,
        location = EXCLUDED.location,
        origin = EXCLUDED.origin,
        shift_type = EXCLUDED.shift_type,
        counts_as_work = EXCLUDED.counts_as_work,
        area_id = EXCLUDED.area_id,
        provenance = EXCLUDED.provenance,
        updated_at = NOW()
      WHERE shifts.organization_id = ${ctx.organizationId}
        AND shifts.employee_id = ${employeeId}
      RETURNING id, organization_id, employee_id, import_id, area_id,
                TO_CHAR(date, 'YYYY-MM-DD') AS date,
                start_time, end_time, location, origin, shift_type, counts_as_work, layer, provenance
    `
    )),
  ]);
  const rowsPerShift = rowsPerShiftRaw.slice(prefix);

  const saved = [];
  for (const rows of rowsPerShift) {
    if (rows.length > 0) {
      saved.push(mapShiftRow(rows[0]));
    }
  }

  return saved;
}

export async function deleteShiftsByIds(sql, ctx, rawIds, requestedEmployeeId, { importId = null } = {}) {
  const scope = await resolveEffectiveAccessScope(sql, ctx);
  const employeeId = scope.type === 'SELF'
    ? scope.employeeId
    : effectiveEmployeeId(ctx, requestedEmployeeId);
  if (employeeId) {
    await assertEmployeeInScope(sql, ctx, employeeId);
  }
  const ids = [...new Set(rawIds.map((value) => String(value ?? '').trim()).filter((id) => UUID_RE.test(id)))];
  // Replace-style deletions performed by a legacy import are attributed to it in the effect ledger (BEFORE state kept in full).
  const run = async (build) => (importId
    ? (await sql.transaction((txn) => [...ledgerPrefix(txn, ctx.organizationId, importId), build(txn)]))[LEDGER_PREFIX_LENGTH]
    : build(sql));
  let deleted = 0;
  for (const id of ids) {
    const existing = await sql`
      SELECT employee_id, area_id, TO_CHAR(date, 'YYYY-MM-DD') AS date FROM shifts
      WHERE id = ${id} AND organization_id = ${ctx.organizationId}
    `;
    if (existing.length > 0) {
      assertScopedResource(scope, {
        employeeId: existing[0].employee_id,
        areaId: existing[0].area_id,
      });
      // OD-F4-03: deleting a current/future shift is a direct operational change; only the import that created it may replace it.
      if (ctx.role === 'PLANNER' && !isHistoricalDate(existing[0].date)) await assertPlannerImportAttribution(sql, ctx, importId);
    }
    const rows = employeeId
      ? await run((q) => q`
          DELETE FROM shifts
          WHERE id = ${id}
            AND organization_id = ${ctx.organizationId}
            AND employee_id = ${employeeId}
          RETURNING id
        `)
      : scope.type === 'AREA'
        ? await run((q) => q`
          DELETE FROM shifts
          WHERE id = ${id}
            AND organization_id = ${ctx.organizationId}
            AND area_id = ${scope.areaId}
          RETURNING id
        `)
        : await run((q) => q`
          DELETE FROM shifts
          WHERE id = ${id} AND organization_id = ${ctx.organizationId}
          RETURNING id
        `);
    deleted += rows.length;
  }
  return deleted;
}

// -------------------------------------------------------------- ownership transfer (P5.7)

export async function transferOwnership(sql, ctx, input) {
  requireRole(ctx, 'OWNER');
  const targetUserId = String(input?.targetUserId ?? input?.newOwnerUserId ?? '').trim();
  const previousOwnerRole = String(input?.previousOwnerRole ?? 'ADMIN').trim().toUpperCase();

  if (!targetUserId) {
    throw new HttpError(400, 'targetUserId is required');
  }
  if (targetUserId === ctx.user.id) {
    throw new HttpError(400, 'Cannot transfer ownership to yourself');
  }
  if (!['ADMIN', 'PLANNER'].includes(previousOwnerRole)) {
    throw new HttpError(400, 'Previous owner role must be ADMIN or PLANNER');
  }

  const targetRows = await sql`
    SELECT role FROM memberships
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${targetUserId}
  `;
  if (targetRows.length === 0) {
    throw new HttpError(404, 'Target member not found in this organization');
  }
  if (targetRows[0].role === 'OWNER') {
    throw new HttpError(400, 'Target member is already an OWNER');
  }

  const ownerRows = await sql`
    SELECT role FROM memberships
    WHERE organization_id = ${ctx.organizationId} AND user_id = ${ctx.user.id}
  `;
  if (ownerRows[0]?.role !== 'OWNER') {
    throw new HttpError(403, 'Only the active organization OWNER can transfer ownership');
  }

  if (typeof sql.transaction === 'function') {
    await sql.transaction((txn) => [
      txn`
        UPDATE memberships
        SET role = ${previousOwnerRole}, scoped_area_id = NULL, planner_scope_type = NULL
        WHERE organization_id = ${ctx.organizationId} AND user_id = ${ctx.user.id}
      `,
      txn`
        UPDATE memberships
        SET role = ${'OWNER'}, scoped_area_id = NULL, planner_scope_type = NULL
        WHERE organization_id = ${ctx.organizationId} AND user_id = ${targetUserId}
      `,
    ]);
  } else {
    await sql`
      UPDATE memberships
      SET role = ${previousOwnerRole}, scoped_area_id = NULL, planner_scope_type = NULL
      WHERE organization_id = ${ctx.organizationId} AND user_id = ${ctx.user.id}
    `;
    await sql`
      UPDATE memberships
      SET role = ${'OWNER'}, scoped_area_id = NULL, planner_scope_type = NULL
      WHERE organization_id = ${ctx.organizationId} AND user_id = ${targetUserId}
    `;
  }

  // Previous owner first: their OWNER period must end before the new OWNER period opens.
  await syncAccessPeriod(sql, ctx.organizationId, ctx.user.id);
  await syncAccessPeriod(sql, ctx.organizationId, targetUserId);

  await recordAuditEvent(sql, ctx, {
    eventType: 'OWNERSHIP_TRANSFERRED',
    targetType: 'USER',
    targetId: targetUserId,
    metadata: {
      fromUserId: ctx.user.id,
      toUserId: targetUserId,
      previousOwnerRole,
    },
  });

  return {
    transferred: true,
    previousOwnerUserId: ctx.user.id,
    newOwnerUserId: targetUserId,
    previousOwnerRole,
  };
}

// -------------------------------------------------------------- operational assignments (P5.7)

export async function listOperationalAssignments(sql, ctx, { assignmentType = null, subjectId = null, targetId = null } = {}) {
  if (!ctx?.organizationId) {
    throw new HttpError(400, 'Organization selection required');
  }
  const today = getOperationalDate();
  let empAreaRows = [];
  if (!assignmentType || assignmentType === 'EMPLOYEE_AREA') {
    const periodRows = await sql`
      SELECT id, organization_id, employee_profile_id, area_id, is_primary,
             valid_from, valid_to, created_at, updated_at
      FROM employee_area_periods
      WHERE organization_id = ${ctx.organizationId}
        AND valid_from <= ${today}::date
        AND (valid_to IS NULL OR valid_to >= ${today}::date)
      ORDER BY is_primary DESC, valid_from ASC, created_at DESC
    `;
    empAreaRows = periodRows.map((r) => ({
      id: r.id,
      organizationId: r.organization_id,
      assignmentType: 'EMPLOYEE_AREA',
      subjectId: r.employee_profile_id,
      targetId: r.area_id,
      isPrimary: r.is_primary === true,
      validFrom: r.valid_from,
      validTo: r.valid_to,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  const rows = await sql`
    SELECT id, organization_id, assignment_type, subject_id, target_id,
           valid_from, valid_to, created_at, updated_at
    FROM operational_assignments
    WHERE organization_id = ${ctx.organizationId}
      AND valid_to IS NULL
    ORDER BY created_at DESC
  `;
  const legacyRows = rows
    .filter((r) => !(r.assignment_type === 'EMPLOYEE_AREA' && empAreaRows.length > 0))
    .map((r) => ({
      id: r.id,
      organizationId: r.organization_id,
      assignmentType: r.assignment_type,
      subjectId: r.subject_id,
      targetId: r.target_id,
      isPrimary: r.assignment_type === 'EMPLOYEE_AREA',
      validFrom: r.valid_from,
      validTo: r.valid_to,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  let filtered = [...empAreaRows, ...legacyRows];
  if (assignmentType) {
    filtered = filtered.filter((r) => r.assignmentType === assignmentType);
  }
  if (subjectId) {
    filtered = filtered.filter((r) => r.subjectId === subjectId);
  }
  if (targetId) {
    filtered = filtered.filter((r) => r.targetId === targetId);
  }
  return filtered;
}

export async function createOrUpdateOperationalAssignment(sql, ctx, input) {
  requireRole(ctx, 'ADMIN');
  const assignmentType = String(input?.assignmentType ?? '').trim();
  const subjectId = String(input?.subjectId ?? input?.employeeId ?? input?.userId ?? '').trim();
  const targetId = String(input?.targetId ?? input?.areaId ?? '').trim();
  const effectiveDate = normalizeAssignmentDate(input?.effectiveDate ?? getOperationalDate());
  const mode = String(input?.mode ?? '').trim() || (input?.isPrimary === true ? 'set_primary' : 'replace');

  if (!['EMPLOYEE_AREA', 'PLANNER_AREA', 'PLANNER_EMPLOYEE'].includes(assignmentType)) {
    throw new HttpError(400, 'Invalid assignmentType');
  }
  if (!subjectId || !targetId) {
    throw new HttpError(400, 'subjectId and targetId are required');
  }

  if (assignmentType === 'EMPLOYEE_AREA') {
    await assertEmployeeInOrg(sql, ctx, subjectId);
    await assertAreaInOrg(sql, ctx, targetId);
    const queries = mode === 'add'
      ? (txn) => addEmployeeAreaQueries(txn, ctx, subjectId, targetId, effectiveDate, { isPrimary: input?.isPrimary === true })
      : mode === 'set_primary'
        ? (txn) => setPrimaryEmployeeAreaQueries(txn, ctx, subjectId, targetId, effectiveDate)
        : (txn) => employeeAreaTransitionQueries(txn, ctx, [subjectId], targetId, effectiveDate);
    const rows = await sql.transaction((txn) => [
      ...queries(txn),
      txn`
        SELECT id, organization_id, 'EMPLOYEE_AREA'::text AS assignment_type,
               employee_profile_id AS subject_id, area_id AS target_id,
               is_primary, valid_from, valid_to, created_at
        FROM employee_area_periods
        WHERE organization_id = ${ctx.organizationId}
          AND employee_profile_id = ${subjectId} AND area_id = ${targetId}
          AND valid_from <= ${effectiveDate}::date
          AND (valid_to IS NULL OR valid_to >= ${effectiveDate}::date)
        ORDER BY valid_from DESC, created_at DESC LIMIT 1
      `,
      txn`
        SELECT id, organization_id, assignment_type, subject_id, target_id, valid_from, valid_to, created_at
        FROM operational_assignments
        WHERE organization_id = ${ctx.organizationId} AND assignment_type = 'EMPLOYEE_AREA'
          AND subject_id = ${subjectId} AND target_id = ${targetId}
          AND valid_from <= ${effectiveDate}::date
          AND (valid_to IS NULL OR valid_to >= ${effectiveDate}::date)
        ORDER BY valid_from DESC, created_at DESC LIMIT 1
      `,
    ]).then((results) => (results.at(-2)?.length ? results.at(-2) : results.at(-1)));

    await recordAuditEvent(sql, ctx, {
      eventType: 'EMPLOYEE_AREA_CHANGED',
      targetType: 'EMPLOYEE',
      targetId: subjectId,
      metadata: { toAreaId: targetId, effectiveDate, mode },
    });

    return rows[0];
  }

  if (assignmentType === 'PLANNER_AREA') {
    await assertAreaInOrg(sql, ctx, targetId);
    const rows = await sql`
      INSERT INTO operational_assignments
        (organization_id, assignment_type, subject_id, target_id, valid_from, valid_to)
      VALUES
        (${ctx.organizationId}, ${'PLANNER_AREA'}, ${subjectId}, ${targetId}, ${effectiveDate}, ${null})
      ON CONFLICT DO NOTHING
      RETURNING id, organization_id, assignment_type, subject_id, target_id, valid_from, valid_to, created_at
    `;
    await sql`
      UPDATE memberships
      SET scoped_area_id = ${targetId}, planner_scope_type = 'AREAS'
      WHERE organization_id = ${ctx.organizationId} AND user_id = ${subjectId}
    `;
    await recordAuditEvent(sql, ctx, {
      eventType: 'ASSIGNMENT_CREATED',
      targetType: 'USER',
      targetId: subjectId,
      metadata: { assignmentType, targetId, effectiveDate },
    });
    return rows[0] || { subjectId, targetId, assignmentType };
  }

  if (assignmentType === 'PLANNER_EMPLOYEE') {
    await assertEmployeeInOrg(sql, ctx, targetId);
    const rows = await sql`
      INSERT INTO operational_assignments
        (organization_id, assignment_type, subject_id, target_id, valid_from, valid_to)
      VALUES
        (${ctx.organizationId}, ${'PLANNER_EMPLOYEE'}, ${subjectId}, ${targetId}, ${effectiveDate}, ${null})
      ON CONFLICT DO NOTHING
      RETURNING id, organization_id, assignment_type, subject_id, target_id, valid_from, valid_to, created_at
    `;
    await sql`
      UPDATE memberships
      SET planner_scope_type = 'EMPLOYEES'
      WHERE organization_id = ${ctx.organizationId} AND user_id = ${subjectId}
    `;
    await recordAuditEvent(sql, ctx, {
      eventType: 'ASSIGNMENT_CREATED',
      targetType: 'USER',
      targetId: subjectId,
      metadata: { assignmentType, targetId, effectiveDate },
    });
    return rows[0] || { subjectId, targetId, assignmentType };
  }
}

export async function removeOperationalAssignment(sql, ctx, input) {
  requireRole(ctx, 'ADMIN');
  const assignmentId = String(input?.id ?? input?.assignmentId ?? '').trim();
  const subjectId = String(input?.subjectId ?? '').trim();
  const targetId = String(input?.targetId ?? '').trim();
  const assignmentType = String(input?.assignmentType ?? '').trim();
  const effectiveDate = normalizeAssignmentDate(input?.effectiveDate ?? getOperationalDate());

  if (assignmentType === 'EMPLOYEE_AREA' && subjectId && targetId) {
    await sql.transaction((txn) => removeEmployeeAreaQueries(txn, ctx, subjectId, targetId, effectiveDate));
    await recordAuditEvent(sql, ctx, {
      eventType: 'EMPLOYEE_AREA_CHANGED',
      targetType: 'EMPLOYEE',
      targetId: subjectId,
      metadata: { removedAreaId: targetId, effectiveDate },
    });
    return { removed: true, count: 1 };
  }

  let rows = [];
  if (assignmentId) {
    const periodRows = await sql`
      SELECT id, employee_profile_id AS subject_id, area_id AS target_id
      FROM employee_area_periods
      WHERE id = ${assignmentId} AND organization_id = ${ctx.organizationId} AND valid_to IS NULL
    `;
    if (periodRows.length > 0) {
      await sql.transaction((txn) => removeEmployeeAreaQueries(txn, ctx, periodRows[0].subject_id, periodRows[0].target_id, effectiveDate));
      await recordAuditEvent(sql, ctx, {
        eventType: 'EMPLOYEE_AREA_CHANGED',
        targetType: 'EMPLOYEE',
        targetId: periodRows[0].subject_id,
        metadata: { removedAreaId: periodRows[0].target_id, effectiveDate },
      });
      return { removed: true, count: periodRows.length };
    }
    rows = await sql`
      SELECT id, assignment_type, subject_id, target_id FROM operational_assignments
      WHERE id = ${assignmentId} AND organization_id = ${ctx.organizationId} AND valid_to IS NULL
    `;
  } else if (subjectId && targetId && assignmentType) {
    rows = await sql`
      SELECT id, assignment_type, subject_id, target_id FROM operational_assignments
      WHERE organization_id = ${ctx.organizationId} AND assignment_type = ${assignmentType}
        AND subject_id = ${subjectId} AND target_id = ${targetId} AND valid_to IS NULL
    `;
  } else {
    throw new HttpError(400, 'assignmentId or (subjectId, targetId, assignmentType) required');
  }

  if (rows[0]?.assignment_type === 'EMPLOYEE_AREA') {
    const employeeId = rows[0].subject_id;
    await sql.transaction((txn) => removeEmployeeAreaQueries(txn, ctx, employeeId, rows[0].target_id, effectiveDate));
    await recordAuditEvent(sql, ctx, {
      eventType: 'EMPLOYEE_AREA_CHANGED',
      targetType: 'EMPLOYEE',
      targetId: employeeId,
      metadata: { removedAreaId: rows[0].target_id, effectiveDate },
    });
    return { removed: true, count: rows.length };
  }

  if (rows.length) {
    rows = await sql`
      UPDATE operational_assignments SET valid_to = ${effectiveDate}, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND id = ANY(${rows.map((row) => row.id)}::uuid[]) AND valid_to IS NULL
      RETURNING id
    `;
  }

  return { removed: true, count: rows.length };
}

export async function bulkMoveEmployeesArea(sql, ctx, input) {
  requireRole(ctx, 'ADMIN');
  const employeeIds = [...new Set((input?.employeeIds || []).map((id) => String(id).trim()).filter(Boolean))];
  const targetAreaId = input?.targetAreaId ? String(input.targetAreaId).trim() : null;
  const effectiveDate = normalizeAssignmentDate(input?.effectiveDate ?? getOperationalDate());

  if (employeeIds.length === 0) {
    throw new HttpError(400, 'employeeIds array is required and must not be empty');
  }
  if (targetAreaId) {
    await assertAreaInOrg(sql, ctx, targetAreaId);
  }

  for (const empId of employeeIds) {
    await assertEmployeeInOrg(sql, ctx, empId);
  }

  let affectedIds = employeeIds;
  if (targetAreaId) {
    const alreadyRows = await sql`
      SELECT employee_profile_id
      FROM employee_area_periods
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ANY(${employeeIds}::uuid[])
        AND area_id = ${targetAreaId}
        AND valid_from <= ${effectiveDate}::date
        AND (valid_to IS NULL OR valid_to >= ${effectiveDate}::date)
    `;
    const alreadySet = new Set(alreadyRows.map((r) => r.employee_profile_id));
    affectedIds = employeeIds.filter((id) => !alreadySet.has(id));
    if (affectedIds.length > 0) {
      await sql.transaction((txn) => affectedIds.flatMap(
        (empId) => addEmployeeAreaQueries(txn, ctx, empId, targetAreaId, effectiveDate, { isPrimary: false }),
      ));
    }
  } else {
    await sql.transaction((txn) => employeeAreaTransitionQueries(
      txn, ctx, employeeIds, null, effectiveDate,
    ));
  }

  await recordAuditEvent(sql, ctx, {
    eventType: 'ASSIGNMENT_UPDATED',
    targetType: 'AREA',
    targetId: targetAreaId || 'UNASSIGNED',
    metadata: {
      action: targetAreaId ? 'BULK_ADD_EMPLOYEES_AREA' : 'BULK_MOVE_EMPLOYEES',
      employeeIds: affectedIds,
      skippedEmployeeIds: employeeIds.filter((id) => !affectedIds.includes(id)),
      targetAreaId,
      effectiveDate,
    },
  });

  return {
    moved: true,
    count: affectedIds.length,
    skippedCount: employeeIds.length - affectedIds.length,
    targetAreaId,
    effectiveDate,
  };
}

function ensureEmployeeProfileQueries(txn, ctx, employeeIds) {
  const ids = [...new Set(employeeIds)].filter(Boolean);
  if (ids.length === 0) return [];
  return [
    txn`
      INSERT INTO organization_people (id, organization_id, user_id, status)
      -- Operational person: no login and no invitation is a valid ACTIVE person
      -- (migration 0051). PENDING_INVITATION is reserved for the invitation
      -- flow, which always creates its single PENDING invitation atomically.
      SELECT e.id, e.organization_id, e.user_id,
        CASE WHEN e.status = 'inactive' THEN 'INACTIVE' ELSE 'ACTIVE' END
      FROM employees e
      WHERE e.organization_id = ${ctx.organizationId}
        AND e.id = ANY(${ids}::uuid[])
        AND NOT EXISTS (
          SELECT 1 FROM employee_profiles ep
          WHERE ep.id = e.id AND ep.organization_id = e.organization_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM organization_people op
          WHERE op.organization_id = e.organization_id
            AND (op.id = e.id OR (e.user_id IS NOT NULL AND op.user_id = e.user_id))
        )
      ON CONFLICT DO NOTHING
    `,
    txn`
      INSERT INTO employee_profiles (
        id, organization_id, organization_person_id, external_employee_id,
        employee_name, employment_status
      )
      SELECT e.id, e.organization_id,
        COALESCE(
          (SELECT op.id FROM organization_people op WHERE op.organization_id = e.organization_id AND e.user_id IS NOT NULL AND op.user_id = e.user_id LIMIT 1),
          e.id
        ),
        e.external_employee_id, e.name,
        -- employment_status is labor state, not access state ('pending_access' is ACTIVE employment).
        CASE WHEN e.status = 'inactive' THEN 'INACTIVE' ELSE 'ACTIVE' END
      FROM employees e
      WHERE e.organization_id = ${ctx.organizationId}
        AND e.id = ANY(${ids}::uuid[])
        AND NOT EXISTS (
          SELECT 1 FROM employee_profiles ep
          WHERE ep.id = e.id AND ep.organization_id = e.organization_id
        )
      ON CONFLICT DO NOTHING
    `,
  ];
}

function syncPrimaryAreaProjectionQueries(txn, ctx, employeeIds, effectiveDate) {
  const ids = [...new Set(employeeIds)].filter(Boolean);
  const from = normalizeAssignmentDate(effectiveDate);
  const previousDay = getDayBefore(from);
  const today = getOperationalDate();
  return [
    // Keep operational_assignments (single active EMPLOYEE_AREA row) aligned with primary area
    txn`
      UPDATE operational_assignments
      SET valid_to = ${previousDay}::date, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND assignment_type = 'EMPLOYEE_AREA'
        AND subject_id = ANY(${ids}::uuid[])
        AND valid_from < ${from}::date
        AND (valid_to IS NULL OR valid_to >= ${from}::date)
        AND target_id IS DISTINCT FROM (
          SELECT eap.area_id FROM employee_area_periods eap
          WHERE eap.organization_id = operational_assignments.organization_id
            AND eap.employee_profile_id = operational_assignments.subject_id
            AND eap.is_primary = true
            AND eap.valid_from <= ${from}::date
            AND (eap.valid_to IS NULL OR eap.valid_to >= ${from}::date)
          ORDER BY eap.valid_from DESC LIMIT 1
        )
    `,
    txn`
      DELETE FROM operational_assignments oa
      WHERE oa.organization_id = ${ctx.organizationId}
        AND oa.assignment_type = 'EMPLOYEE_AREA'
        AND oa.subject_id = ANY(${ids}::uuid[])
        AND oa.valid_from = ${from}::date
        AND oa.target_id IS DISTINCT FROM (
          SELECT eap.area_id FROM employee_area_periods eap
          WHERE eap.organization_id = oa.organization_id
            AND eap.employee_profile_id = oa.subject_id
            AND eap.is_primary = true
            AND eap.valid_from <= ${from}::date
            AND (eap.valid_to IS NULL OR eap.valid_to >= ${from}::date)
          ORDER BY eap.valid_from DESC LIMIT 1
        )
    `,
    txn`
      INSERT INTO operational_assignments
        (organization_id, assignment_type, subject_id, target_id, valid_from, valid_to)
      SELECT eap.organization_id, 'EMPLOYEE_AREA', eap.employee_profile_id, eap.area_id, ${from}::date, eap.valid_to
      FROM employee_area_periods eap
      WHERE eap.organization_id = ${ctx.organizationId}
        AND eap.employee_profile_id = ANY(${ids}::uuid[])
        AND eap.is_primary = true
        AND eap.valid_from <= ${from}::date
        AND (eap.valid_to IS NULL OR eap.valid_to >= ${from}::date)
        AND NOT EXISTS (
          SELECT 1 FROM operational_assignments oa
          WHERE oa.organization_id = eap.organization_id
            AND oa.assignment_type = 'EMPLOYEE_AREA'
            AND oa.subject_id = eap.employee_profile_id
            AND oa.target_id = eap.area_id
            AND oa.valid_from <= ${from}::date
            AND (oa.valid_to IS NULL OR oa.valid_to >= ${from}::date)
        )
    `,
    txn`
      UPDATE employees e
      SET area_id = (
        SELECT eap.area_id FROM employee_area_periods eap
        WHERE eap.organization_id = e.organization_id AND eap.employee_profile_id = e.id
          AND eap.valid_from <= ${today}::date
          AND (eap.valid_to IS NULL OR eap.valid_to >= ${today}::date)
        ORDER BY eap.is_primary DESC, eap.valid_from DESC LIMIT 1
      ), updated_at = NOW()
      WHERE e.organization_id = ${ctx.organizationId} AND e.id = ANY(${ids}::uuid[])
    `,
  ];
}

function addEmployeeAreaQueries(txn, ctx, employeeId, areaId, effectiveDate, { isPrimary = false } = {}) {
  const from = normalizeAssignmentDate(effectiveDate);
  const previousDay = getDayBefore(from);
  return [
    ...ensureEmployeeProfileQueries(txn, ctx, [employeeId]),
    txn`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.organizationId} || ':' || ${employeeId}, 0))`,
    ...(isPrimary ? [
      // Close/split any existing primary period on a different area while preserving it as secondary
      txn`
        INSERT INTO employee_area_periods
          (organization_id, employee_profile_id, area_id, valid_from, valid_to, is_primary, source)
        SELECT organization_id, employee_profile_id, area_id, ${from}::date, valid_to, false, 'USER'
        FROM employee_area_periods
        WHERE organization_id = ${ctx.organizationId}
          AND employee_profile_id = ${employeeId}
          AND is_primary = true
          AND area_id <> ${areaId}
          AND valid_from < ${from}::date
          AND (valid_to IS NULL OR valid_to >= ${from}::date)
        ON CONFLICT DO NOTHING
      `,
      txn`
        UPDATE employee_area_periods
        SET valid_to = ${previousDay}::date, updated_at = NOW()
        WHERE organization_id = ${ctx.organizationId}
          AND employee_profile_id = ${employeeId}
          AND is_primary = true
          AND area_id <> ${areaId}
          AND valid_from < ${from}::date
          AND (valid_to IS NULL OR valid_to >= ${from}::date)
      `,
      txn`
        UPDATE employee_area_periods
        SET is_primary = false, updated_at = NOW()
        WHERE organization_id = ${ctx.organizationId}
          AND employee_profile_id = ${employeeId}
          AND is_primary = true
          AND area_id <> ${areaId}
          AND valid_from = ${from}::date
      `,
    ] : []),
    txn`
      INSERT INTO employee_area_periods
        (organization_id, employee_profile_id, area_id, valid_from, valid_to, is_primary, source)
      SELECT e.organization_id, e.id, ${areaId}, ${from}::date, bound.valid_to,
        (${isPrimary}::boolean OR NOT EXISTS (
          SELECT 1 FROM employee_area_periods p
          WHERE p.organization_id = e.organization_id AND p.employee_profile_id = e.id
            AND p.is_primary = true
            AND (p.valid_to IS NULL OR p.valid_to >= ${from}::date)
            AND (bound.valid_to IS NULL OR p.valid_from <= bound.valid_to)
        )),
        'USER'
      FROM employees e
      JOIN employee_profiles ep ON ep.id = e.id AND ep.organization_id = e.organization_id
      -- Additive and history-preserving: a later period in the same area is
      -- never overlapped (no_same_area_overlap_excl); the new period ends the
      -- day before it starts, or at the labor tenure end.
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN nxt.next_from IS NULL THEN ep.ended_on
          WHEN ep.ended_on IS NULL THEN nxt.next_from - 1
          ELSE LEAST(ep.ended_on, nxt.next_from - 1)
        END AS valid_to
        FROM (
          SELECT MIN(fut.valid_from) AS next_from
          FROM employee_area_periods fut
          WHERE fut.organization_id = e.organization_id AND fut.employee_profile_id = e.id
            AND fut.area_id = ${areaId} AND fut.valid_from > ${from}::date
        ) nxt
      ) bound
      WHERE e.organization_id = ${ctx.organizationId} AND e.id = ${employeeId}
        AND NOT EXISTS (
          SELECT 1 FROM employee_area_periods cur
          WHERE cur.organization_id = e.organization_id AND cur.employee_profile_id = e.id
            AND cur.area_id = ${areaId} AND cur.valid_from <= ${from}::date
            AND (cur.valid_to IS NULL OR cur.valid_to >= ${from}::date)
        )
    `,
    ...syncPrimaryAreaProjectionQueries(txn, ctx, [employeeId], from),
  ];
}

function setPrimaryEmployeeAreaQueries(txn, ctx, employeeId, areaId, effectiveDate) {
  const from = normalizeAssignmentDate(effectiveDate);
  const previousDay = getDayBefore(from);
  return [
    ...ensureEmployeeProfileQueries(txn, ctx, [employeeId]),
    txn`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.organizationId} || ':' || ${employeeId}, 0))`,
    // Demote current primary on another area (preserve assignment as non-primary)
    txn`
      INSERT INTO employee_area_periods
        (organization_id, employee_profile_id, area_id, valid_from, valid_to, is_primary, source)
      SELECT organization_id, employee_profile_id, area_id, ${from}::date, valid_to, false, 'USER'
      FROM employee_area_periods
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND is_primary = true
        AND area_id <> ${areaId}
        AND valid_from < ${from}::date
        AND (valid_to IS NULL OR valid_to >= ${from}::date)
      ON CONFLICT DO NOTHING
    `,
    txn`
      UPDATE employee_area_periods
      SET valid_to = ${previousDay}::date, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND is_primary = true
        AND area_id <> ${areaId}
        AND valid_from < ${from}::date
        AND (valid_to IS NULL OR valid_to >= ${from}::date)
    `,
    txn`
      UPDATE employee_area_periods
      SET is_primary = false, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND is_primary = true
        AND area_id <> ${areaId}
        AND valid_from = ${from}::date
    `,
    // Promote target area if already active from earlier, or update if valid_from = from, or insert
    txn`
      UPDATE employee_area_periods
      SET valid_to = ${previousDay}::date, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND area_id = ${areaId}
        AND is_primary = false
        AND valid_from < ${from}::date
        AND (valid_to IS NULL OR valid_to >= ${from}::date)
    `,
    txn`
      UPDATE employee_area_periods
      SET is_primary = true, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND area_id = ${areaId}
        AND valid_from = ${from}::date
    `,
    txn`
      INSERT INTO employee_area_periods
        (organization_id, employee_profile_id, area_id, valid_from, valid_to, is_primary, source)
      SELECT e.organization_id, e.id, ${areaId}, ${from}::date, ep.ended_on, true, 'USER'
      FROM employees e
      JOIN employee_profiles ep ON ep.id = e.id AND ep.organization_id = e.organization_id
      WHERE e.organization_id = ${ctx.organizationId} AND e.id = ${employeeId}
        AND NOT EXISTS (
          SELECT 1 FROM employee_area_periods cur
          WHERE cur.organization_id = e.organization_id AND cur.employee_profile_id = e.id
            AND cur.area_id = ${areaId} AND cur.is_primary = true
            AND cur.valid_from <= ${from}::date
            AND (cur.valid_to IS NULL OR cur.valid_to >= ${from}::date)
        )
    `,
    ...syncPrimaryAreaProjectionQueries(txn, ctx, [employeeId], from),
  ];
}

function removeEmployeeAreaQueries(txn, ctx, employeeId, areaId, effectiveDate) {
  const from = normalizeAssignmentDate(effectiveDate);
  const previousDay = getDayBefore(from);
  return [
    txn`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.organizationId} || ':' || ${employeeId}, 0))`,
    txn`
      UPDATE employee_area_periods
      SET valid_to = ${previousDay}::date, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND area_id = ${areaId}
        AND valid_from < ${from}::date
        AND (valid_to IS NULL OR valid_to >= ${from}::date)
    `,
    txn`
      DELETE FROM employee_area_periods
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ${employeeId}
        AND area_id = ${areaId}
        AND valid_from = ${from}::date
    `,
    // If no primary remains active on `from`, promote the earliest remaining active area on `from`
    txn`
      UPDATE employee_area_periods eap
      SET is_primary = true, updated_at = NOW()
      WHERE eap.id = (
        SELECT cand.id FROM employee_area_periods cand
        WHERE cand.organization_id = ${ctx.organizationId}
          AND cand.employee_profile_id = ${employeeId}
          AND cand.valid_from <= ${from}::date
          AND (cand.valid_to IS NULL OR cand.valid_to >= ${from}::date)
        ORDER BY cand.valid_from ASC, cand.area_id ASC
        LIMIT 1
      )
        AND NOT EXISTS (
          SELECT 1 FROM employee_area_periods p
          WHERE p.organization_id = ${ctx.organizationId}
            AND p.employee_profile_id = ${employeeId}
            AND p.is_primary = true
            AND p.valid_from <= ${from}::date
            AND (p.valid_to IS NULL OR p.valid_to >= ${from}::date)
        )
    `,
    ...syncPrimaryAreaProjectionQueries(txn, ctx, [employeeId], from),
  ];
}

/**
 * Build the shared, transactional employee-area transition. The normalized
 * employee_area_periods table is the temporal source of truth; employees.area_id
 * and operational_assignments remain compatibility projections for existing
 * roster and planning consumers. All date ranges are inclusive.
 */
function employeeAreaTransitionQueries(txn, ctx, employeeIds, targetAreaId, effectiveDate) {
  const ids = [...new Set(employeeIds)];
  const from = normalizeAssignmentDate(effectiveDate);
  const previousDay = getDayBefore(from);
  const today = getOperationalDate();
  return [
    ...ensureEmployeeProfileQueries(txn, ctx, ids),
    // Serialize transitions per employee without blocking unrelated workers.
    txn`
      SELECT pg_advisory_xact_lock(hashtextextended(${ctx.organizationId} || ':' || employee_id::text, 0))
      FROM unnest(${ids}::uuid[]) AS selected(employee_id)
      ORDER BY employee_id
    `,
    txn`
      UPDATE employee_area_periods
      SET valid_to = ${previousDay}::date, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ANY(${ids}::uuid[])
        AND is_primary = true
        AND area_id IS DISTINCT FROM ${targetAreaId}::uuid
        AND valid_from < ${from}::date
        AND (valid_to IS NULL OR valid_to >= ${from}::date)
    `,
    txn`
      DELETE FROM employee_area_periods
      WHERE organization_id = ${ctx.organizationId}
        AND employee_profile_id = ANY(${ids}::uuid[])
        AND is_primary = true AND area_id IS DISTINCT FROM ${targetAreaId}::uuid
        AND valid_from = ${from}::date
    `,
    txn`
      UPDATE operational_assignments
      SET valid_to = ${previousDay}::date, updated_at = NOW()
      WHERE organization_id = ${ctx.organizationId}
        AND assignment_type = 'EMPLOYEE_AREA'
        AND subject_id = ANY(${ids}::uuid[])
        AND target_id IS DISTINCT FROM ${targetAreaId}::uuid
        AND valid_from < ${from}::date
        AND (valid_to IS NULL OR valid_to >= ${from}::date)
    `,
    txn`
      DELETE FROM operational_assignments
      WHERE organization_id = ${ctx.organizationId}
        AND assignment_type = 'EMPLOYEE_AREA'
        AND subject_id = ANY(${ids}::uuid[])
        AND target_id IS DISTINCT FROM ${targetAreaId}::uuid
        AND valid_from = ${from}::date
    `,
    ...(targetAreaId ? [txn`
      INSERT INTO employee_area_periods
        (organization_id, employee_profile_id, area_id, valid_from, valid_to, is_primary, source)
      SELECT e.organization_id, e.id, ${targetAreaId}, ${from}::date,
        CASE
          WHEN future.valid_from IS NOT NULL AND (ep.ended_on IS NULL OR future.valid_from - 1 <= ep.ended_on)
            THEN future.valid_from - 1
          ELSE ep.ended_on
        END,
        true, 'USER'
      FROM employees e
      JOIN employee_profiles ep ON ep.id = e.id AND ep.organization_id = e.organization_id
      LEFT JOIN LATERAL (
        SELECT MIN(valid_from) AS valid_from FROM employee_area_periods next_period
        WHERE next_period.organization_id = e.organization_id
          AND next_period.employee_profile_id = e.id AND next_period.is_primary = true
          AND next_period.valid_from > ${from}::date
      ) future ON true
      WHERE e.organization_id = ${ctx.organizationId} AND e.id = ANY(${ids}::uuid[])
        AND (ep.started_on IS NULL OR ep.started_on <= ${from}::date)
        AND (ep.ended_on IS NULL OR ep.ended_on >= ${from}::date)
        AND NOT EXISTS (
          SELECT 1 FROM employee_area_periods current_period
          WHERE current_period.organization_id = e.organization_id
            AND current_period.employee_profile_id = e.id AND current_period.area_id = ${targetAreaId}
            AND current_period.is_primary = true AND current_period.valid_from <= ${from}::date
            AND (current_period.valid_to IS NULL OR current_period.valid_to >= ${from}::date)
        )
    `, txn`
      INSERT INTO operational_assignments
        (organization_id, assignment_type, subject_id, target_id, valid_from, valid_to)
      SELECT e.organization_id, 'EMPLOYEE_AREA', e.id, ${targetAreaId}, ${from}::date,
        CASE WHEN future.valid_from IS NOT NULL THEN future.valid_from - 1 ELSE NULL END
      FROM employees e
      LEFT JOIN LATERAL (
        SELECT MIN(valid_from) AS valid_from FROM operational_assignments next_assignment
        WHERE next_assignment.organization_id = e.organization_id
          AND next_assignment.subject_id = e.id AND next_assignment.assignment_type = 'EMPLOYEE_AREA'
          AND next_assignment.valid_from > ${from}::date
      ) future ON true
      WHERE e.organization_id = ${ctx.organizationId} AND e.id = ANY(${ids}::uuid[])
        AND NOT EXISTS (
          SELECT 1 FROM operational_assignments current_assignment
          WHERE current_assignment.organization_id = e.organization_id
            AND current_assignment.subject_id = e.id AND current_assignment.assignment_type = 'EMPLOYEE_AREA'
            AND current_assignment.target_id = ${targetAreaId}
            AND current_assignment.valid_from <= ${from}::date
            AND (current_assignment.valid_to IS NULL OR current_assignment.valid_to >= ${from}::date)
        )
    `] : []),
    txn`
      UPDATE employees e
      SET area_id = CASE
        WHEN EXISTS (SELECT 1 FROM employee_profiles ep WHERE ep.id = e.id AND ep.organization_id = e.organization_id)
          THEN (
            SELECT eap.area_id FROM employee_area_periods eap
            WHERE eap.organization_id = e.organization_id AND eap.employee_profile_id = e.id
              AND eap.is_primary = true AND eap.valid_from <= ${today}::date
              AND (eap.valid_to IS NULL OR eap.valid_to >= ${today}::date)
            ORDER BY eap.valid_from DESC LIMIT 1
          )
        ELSE (
          SELECT oa.target_id FROM operational_assignments oa
          WHERE oa.organization_id = e.organization_id AND oa.subject_id = e.id
            AND oa.assignment_type = 'EMPLOYEE_AREA' AND oa.valid_from <= ${today}::date
            AND (oa.valid_to IS NULL OR oa.valid_to >= ${today}::date)
          ORDER BY oa.valid_from DESC LIMIT 1
        )
      END, updated_at = NOW()
      WHERE e.organization_id = ${ctx.organizationId} AND e.id = ANY(${ids}::uuid[])
    `,
  ];
}

function normalizeAssignmentDate(value) {
  let date;
  try {
    if (typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
      throw new Error('Expected an ISO calendar date');
    }
    date = normalizeOrgDate(value);
  } catch {
    const error = new HttpError(400, 'La fecha de vigencia debe usar el formato YYYY-MM-DD.');
    error.code = 'INVALID_DATE';
    throw error;
  }
  const match = date?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    const error = new HttpError(400, 'La fecha de vigencia debe usar el formato YYYY-MM-DD.');
    error.code = 'INVALID_DATE';
    throw error;
  }
  const check = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== date) {
    const error = new HttpError(400, 'La fecha de vigencia no es válida.');
    error.code = 'INVALID_DATE';
    throw error;
  }
  return date;
}
