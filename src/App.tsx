import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { flushSync } from 'react-dom';
import { Shift } from './lib/types';
import { getMonthDaysISO, getPlannerWeekStartPreference } from './lib/week';
import { clearAnonymousShiftDraft, loadShifts, normalizeShift, syncShiftChanges } from './lib/storage';
import { findDomainShiftConflict } from './lib/shift-compatibility';

import { fingerprintShift } from './lib/import-dedup';
import { classifyHistoricalIncoming } from './lib/import-historical-conflicts';
import { reconcileImport, ReconciliationReport } from './lib/import-reconciliation';
import type { ImportSourceInfo } from './ingestion/parsers/file';
import { getShiftOrigin, getShiftType, hasShiftTimes } from './lib/shifts';
import { getShiftTypeSemantics } from './lib/shift-types';
import { formatEmployeeProfileLabel } from './lib/personas';
import { loadOnboarding, resetOnboarding, shouldShowOnboarding, completeOnboarding as completeOnboardingGuide } from './lib/onboarding';
import { trackTtfvEvent } from './lib/ttfv';
import {
  fetchResolvedSession,
  fetchSession,
  logout,
  setRequestOrganizationId,
  setUnauthorizedHandler,
  switchOrganization,
  completeOnboarding,
  isAdminRole,
  ApiError,
  OrganizationOnboardingInput,
  SessionInfo,
} from './lib/session';
import {
  createRemoteEmployee,
  confirmRemoteFutureImport,
  createRemoteImport,
  updateRemoteImportOutcome,
  listRemoteAreas,
  listRemoteApprovals,
  listRemoteEmployees,
  listRemoteScheduleVersions,
  loadRemoteScheduleSnapshot,
  loadAnnualTargets,
  loadCalendarAnnotations,
  saveImportAnnotations,
  type DayAnnotation,
  loadReconciliation,
  type ReconciliationWorklist,
  loadRemoteShifts,
  listRemoteEmployeeIdsWithShiftsInArea,
  NO_AREA_API_FILTER,
  resolveSourceIdentity,
  matchRemoteEmployee,
  RemoteAnnualTarget,
  RemoteArea,
  RemoteEmployee,
  syncRemoteShifts,
  applyCalendarChangeRemote,
} from './lib/remote';
import { findAreaMismatch } from './lib/areas';
import { resolveInactiveEmployeeMatch } from './lib/inactive-employee';
import { setVlmFallbackSessionActive } from './ingestion/vlm-client';
import { StatisticsModal } from './components/shift-dashboard/StatisticsModal';
import { ReconciliationModal } from './components/shift-dashboard/ReconciliationModal';
import { AnnualTargetModal } from './components/shift-dashboard/AnnualTargetModal';
import { MonthGrid } from './components/shift-dashboard/MonthGrid';
import { usePendingTimeOff } from './components/requests/use-pending-time-off';
import { ConfirmDialog } from './components/ui/ConfirmDialog';
import { ShiftContextDialog, type ShiftContextConfirmation } from './components/shift-dashboard/ShiftContextDialog';
import { changeTypeFor, planShiftContext, type ContextRowInput, type ShiftContextPlan } from './lib/shift-context';
import { ShiftModal } from './components/shift-dashboard/ShiftModal';
import { ImportModal, SelfImportSummary } from './components/shift-dashboard/ImportModal';
import { OnboardingModal } from './components/shift-dashboard/OnboardingModal';
import { SettingsModal } from './components/shift-dashboard/SettingsModal';
import { OrgSelectorModal } from './components/shift-dashboard/OrgSelectorModal';
import { OnboardingChoiceModal } from './components/shift-dashboard/OnboardingChoiceModal';
import { FormatProfileMigrationModal } from './components/shift-dashboard/FormatProfileMigrationModal';
import { EquipoModal } from './components/team/EquipoModal';
import { AcceptInvitationScreen } from './components/AcceptInvitationScreen';
import { ImportHistoryModal } from './components/shift-dashboard/ImportHistoryModal';
import { FormatProfilesModal } from './components/shift-dashboard/FormatProfilesModal';
import { TeamImportModal } from './components/shift-dashboard/TeamImportModal';
import { ImportResultModal, ImportOutcomeReport, TemporalImportReport } from './components/shift-dashboard/ImportResultModal';
import { ModalShell } from './components/ui/ModalShell';
import { RequestCenterModal, type RequestCenterTab } from './components/requests/RequestCenterModal';
import { isDecidable } from './lib/approvals';
import { isTimeOffUiEnabled } from './lib/flags';
import { NewChangeRequestModal } from './components/employee-portal/NewChangeRequestModal';
import { RequestStatus, RequestView } from './components/employee-portal/RequestStatus';
import { WeeklyPlanner } from './components/scheduling/WeeklyPlanner';
import { AuthScreen } from './components/AuthScreen';
import { ForgotPasswordScreen } from './components/ForgotPasswordScreen';
import { ResetPasswordScreen } from './components/ResetPasswordScreen';
import { VerifyEmailScreen } from './components/VerifyEmailScreen';
import { CookieConsent } from './components/CookieConsent';
import { LegalFooter } from './components/LegalFooter';
import { LegalPage } from './components/LegalPage';
import { LandingPage } from './pages/LandingPage';
import { PricingPage } from './pages/PricingPage';
import { navigate, useRoute } from './lib/route';
import { resolvePostLoginDestination, POST_LOGIN_TITLES } from './lib/post-login';
import { SearchableSelect } from './components/ui/SearchableSelect';
import { AppShell, CalendarToolbar } from './components/app-shell/AppShell';
import { ThemeToggle } from './components/ui/ThemeToggle';
import { LanguageToggle } from './components/ui/LanguageToggle';
import { ImportPeriod } from './lib/import-types';
import type { DetectedTeamEmployee } from './ingestion/team-roster';
import { normalizeText } from './ingestion/core/normalize';
import { loadFormatProfiles } from './lib/format-profiles';
import { getFormatProfileStore } from './lib/format-profile-store';
import { translateShiftTypeLabel } from './lib/i18n';
import { useI18n } from './lib/use-i18n';
import { getOperationalDate, getPreviousOperationalDate, isHistoricalDate, shiftOperationalDate } from './lib/operational-date';
import { splitImportByOperationalDate } from './lib/import-temporal';
import type { FutureImportDecision } from './lib/import-temporal';
import { isRiuOrganization } from './lib/riu-schedule';

/** localStorage flag: local→org format-profile migration already resolved
 * (Format Memory v1). Separate from MIGRATION_DONE_KEY — shift data and
 * format profiles migrate independently. */
const FORMAT_PROFILE_MIGRATION_DONE_KEY = 'anclora_shiftimport_format_profiles_migrated_v1';
// Server error codes on shift save that have their own message under conflicts.saveErrors.
const SHIFT_SAVE_ERROR_CODES = new Set([
  'RESOURCE_CONFLICT', 'EMPLOYEE_NOT_ACTIVE', 'PLAN_LIMIT', 'MANUAL_SHIFT_HISTORICAL_ONLY',
  'SELF_IMPORT_FUTURE_FORBIDDEN', 'SCOPE_FORBIDDEN', 'INVALID_REFERENCE', 'SHIFT_TIMES_INCOMPLETE',
]);

function insertShift(current: Shift[], incoming: Shift): Shift[] {
  return [...current.filter((shift) => shift.id !== incoming.id), normalizeShift(incoming)];
}

/** Human-readable snapshot of the imported period, rendered once at confirm
 * time in the active locale (see imports.period_label — the history never
 * retranslates it after the fact). */
function formatImportPeriodLabel(period: ImportPeriod, monthNames: string[]): string {
  if (period.kind === 'single') {
    return `${monthNames[period.month] ?? period.month} ${period.year}`;
  }
  if (period.periods.length === 0) {
    return '';
  }
  const sorted = [...period.periods].sort((a, b) => (a.year - b.year) || (a.month - b.month));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const firstLabel = monthNames[first.month] ?? first.month;
  const lastLabel = monthNames[last.month] ?? last.month;
  return first.year === last.year
    ? `${firstLabel}–${lastLabel} ${first.year}`
    : `${firstLabel} ${first.year}–${lastLabel} ${last.year}`;
}

interface ImportConflictState {
  existing: Shift;
  incoming: Shift;
  resolve: (action: 'replace' | 'skip' | 'abort') => void;
}

interface ImportFailure {
  status: 'blocked' | 'failed' | 'partial';
  reason: string;
  blockingEmployeeId?: string | null;
  blockingEmployeeName?: string | null;
}

interface PendingImportRetry {
  newShifts: Shift[];
  targetPeriod: ImportPeriod;
  selector?: { name: string; externalId: string; employeeId?: string };
  areaId?: string | null;
  fileName?: string;
  fileFingerprint?: string;
  selfImportSummary?: SelfImportSummary;
  futureImportDecision?: FutureImportDecision;
}

interface ImportResolutionState {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  resolve: (confirmed: boolean) => void;
}

interface AppFeedback {
  kind: 'security' | 'alert';
  message: string;
}

interface AppToast {
  tone: 'success' | 'review';
  message: string;
}

function describeShift(shift: Shift, locale: 'es' | 'en', t: (key: string) => string): string {
  const type = translateShiftTypeLabel(getShiftType(shift), locale, getShiftType(shift));
  const origin = getShiftOrigin(shift) === 'IMP' ? t('importConflict.describeImported') : t('importConflict.describeManual');
  const on = t('importConflict.on');
  if (!hasShiftTimes(shift)) {
    return `${origin} ${type} ${on} ${shift.date}`;
  }
  return `${origin} ${type} ${shift.startTime}-${shift.endTime} ${on} ${shift.date}`;
}

/** Calendar area filter sentinel: only employees with no area assignment (not "whole company"). */
const NO_AREA_FILTER = '__NO_AREA__';
/** Short area lists open without a search box. */
const AREA_SEARCH_MIN_OPTIONS = 7;

function App() {
  const { locale, t, tl } = useI18n();
  const legalPath = typeof window !== 'undefined' ? window.location.pathname.replace(/^\/+/, '') : '';
  const route = useRoute();
  const routeRef = useRef(route);
  useEffect(() => {
    routeRef.current = route;
  }, [route]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  // Fase 1: authenticated multi-tenant state. null = guest (local-first flow).
  const [session, setSession] = useState<SessionInfo | null>(null);
  // Session resolution settles as soon as /api/session/me answers (success, guest 401, or error).
  // Public surfaces (/ and /pricing) use this instead of authResolved so the header CTA resolves
  // in milliseconds without waiting seconds for remote shifts/employees hydration.
  const [sessionResolved, setSessionResolved] = useState(false);
  // The app shell must not render while the first session resolution is still
  // in flight: null conflates "guest" with "not resolved yet", and rendering
  // on an indeterminate state is what produces partial-auth flashes.
  const [authResolved, setAuthResolved] = useState(false);
  const [calendarBootstrapLoading, setCalendarBootstrapLoading] = useState(false);
  // Non-critical calendar data (schedule versions, approvals badge,
  // annotations, reconciliation, annual targets) waits until the hydrated area
  // context and the month's shifts are on screen: requesting it earlier
  // competed with the critical path and, with an unresolved area, fetched
  // unscoped data that was immediately requested again.
  // Employee whose shifts are being fetched after a selection change: the
  // non-critical loaders wait for them instead of firing once for the new
  // employee and again when the shifts (calendarDataVersion) arrive.
  const [pendingShiftEmployeeId, setPendingShiftEmployeeId] = useState<string | null>(null);
  const calendarReady = authResolved && !calendarBootstrapLoading;
  const employeeCalendarReady = calendarReady && !pendingShiftEmployeeId;
  // Single fetch of the area's schedule versions, shared by the editable-dates
  // effect and the draft overlay (both used to request /api/schedules).
  const [scheduleVersions, setScheduleVersions] = useState<Awaited<ReturnType<typeof listRemoteScheduleVersions>> | null>(null);
  // React.StrictMode replays mount effects in development. Share the first
  // bootstrap so a multi-organization account does not resolve its session
  // twice before the shell starts organization-scoped hydration.
  const sessionBootstrapRef = useRef<ReturnType<typeof fetchResolvedSession> | null>(null);
  // Bumped on every transition to unauthenticated: async auth work started
  // before the transition (bootstrap, post-login hydration) must never write
  // state afterwards, or it would resurrect org data into the guest view.
  const authEpochRef = useRef(0);
  const sessionRef = useRef<SessionInfo | null>(null);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);
  // VLM fallback availability follows the session: the endpoint is org-scoped,
  // so it is only offered with an active organization context (never guests,
  // never the pending org-choice state).
  useEffect(() => {
    setVlmFallbackSessionActive(Boolean(session?.organizationId));
  }, [session]);
  const [employees, setEmployees] = useState<RemoteEmployee[]>([]);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState<string | null>(null);
  const selectedEmployeeIdRef = useRef<string | null>(null);
  useEffect(() => {
    selectedEmployeeIdRef.current = selectedEmployeeId;
  }, [selectedEmployeeId]);
  // Areas opcionales (0..N por org): loaded with the authenticated bootstrap,
  // always empty in guest mode. selectedAreaId only matters with 2+ active
  // areas (null = whole company); 0/1-area orgs derive their context instead.
  const [areas, setAreas] = useState<RemoteArea[]>([]);
  const [selectedAreaId, setSelectedAreaId] = useState<string | null>(null);
  const [editableScheduleDates, setEditableScheduleDates] = useState<Set<string>>(() => new Set());
  const selectedAreaIdRef = useRef<string | null>(null);
  // Last shift load per (employee, area): the working-employee effect re-runs
  // on every roster identity change and right after hydration/explicit
  // selection, which used to re-request the same month twice.
  const requestCenterChangedRef = useRef(false);
  const lastShiftLoadRef = useRef<{ key: string; at: number } | null>(null);
  const markShiftLoad = useCallback((employeeId: string | null | undefined, areaId: string | null | undefined) => {
    lastShiftLoadRef.current = { key: `${employeeId ?? ''}|${areaId ?? ''}`, at: Date.now() };
  }, []);
  // The working-employee effect only (re)loads when the (employee, area) pair
  // changes; explicit refreshes (save, import, refresh button, hydration)
  // always load and re-mark the pair.
  const isRecentShiftLoad = useCallback((employeeId: string | null | undefined, areaId: string | null | undefined) => (
    lastShiftLoadRef.current?.key === `${employeeId ?? ''}|${areaId ?? ''}`
  ), []);
  useEffect(() => {
    selectedAreaIdRef.current = selectedAreaId;
  }, [selectedAreaId]);
  const [isAuthOpen, setIsAuthOpen] = useState(false);
  // Fase 1.1: explicit organization choice for multi-org accounts.
  const [needsOrgChoice, setNeedsOrgChoice] = useState(false);
  const [formatProfileMigrationOpen, setFormatProfileMigrationOpen] = useState(false);
  const [isEquipoOpen, setIsEquipoOpen] = useState(false);
  const [equipoInitialEmployeeId, setEquipoInitialEmployeeId] = useState<string | null>(null);
  const [equipoRecoveryResult, setEquipoRecoveryResult] = useState<ImportOutcomeReport | null>(null);
  const [isImportHistoryOpen, setIsImportHistoryOpen] = useState(false);
  const [isFormatProfilesOpen, setIsFormatProfilesOpen] = useState(false);
  const [isApprovalsOpen, setIsApprovalsOpen] = useState(false);
  const [requestCenterTab, setRequestCenterTab] = useState<RequestCenterTab>('pending');
  const [pendingApprovalsCount, setPendingApprovalsCount] = useState<number>(0);
  const [isEmployeeRequestsOpen, setIsEmployeeRequestsOpen] = useState(false);
  const [employeeRequestView, setEmployeeRequestView] = useState<RequestView>('list');
  const [isNewEmployeeRequestOpen, setIsNewEmployeeRequestOpen] = useState(false);
  const [employeeRequestRefreshSignal, setEmployeeRequestRefreshSignal] = useState(0);
  const now = new Date();
  const [currentYear, setCurrentYear] = useState(now.getFullYear());
  const [currentMonth, setCurrentMonth] = useState(now.getMonth());
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [appOperation, setAppOperation] = useState<'idle' | 'importing' | 'saving-shift'>('idle');
  const [importResult, setImportResult] = useState<(ReconciliationReport | ImportOutcomeReport | TemporalImportReport) | null>(null);
  const [importResolutionState, setImportResolutionState] = useState<ImportResolutionState | null>(null);
  const [appFeedback, setAppFeedback] = useState<AppFeedback | null>(null);
  const [appToast, setAppToast] = useState<AppToast | null>(null);
  const [pendingImportRetry, setPendingImportRetry] = useState<PendingImportRetry | null>(null);
  const importFailureRef = useRef<ImportFailure | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isOnboardingOpen, setIsOnboardingOpen] = useState(false);
  const [onboardingFile, setOnboardingFile] = useState<File | null>(null);
  // Team import is a planning capability (OWNER / ADMIN / PLANNER), not an administrative one; employee creation inside it stays admin-only.
  const canImportPlanning = session?.role === 'OWNER' || session?.role === 'ADMIN' || session?.role === 'PLANNER';
  const [adminIndividualImport, setAdminIndividualImport] = useState<{ file: File; employee: DetectedTeamEmployee; employeeId: string | null; riuImageAreaId?: string } | null>(null);
  const [editingShiftId, setEditingShiftId] = useState<string | null>(null);
  const [draftShiftDate, setDraftShiftDate] = useState<string | null>(null);
  const [pendingWholeDayOverride, setPendingWholeDayOverride] = useState<{ shift: Shift; fullDayType: string } | null>(null);
  // The day already holds effective assignments: the user must choose Sustituir / Añadir (SDD contextual shift operations).
  const [contextualShift, setContextualShift] = useState<{ shift: Shift; employeeId: string; plan: ShiftContextPlan } | null>(null);
  const [contextualError, setContextualError] = useState<string | null>(null);

  useEffect(() => {
    if (!appToast) return undefined;
    const timeout = window.setTimeout(() => setAppToast(null), 5000);
    return () => window.clearTimeout(timeout);
  }, [appToast]);
  const [importConflictState, setImportConflictState] = useState<ImportConflictState | null>(null);
  const isImporting = appOperation === 'importing';
  const isSavingShift = appOperation === 'saving-shift';
  const hasImportConflict = importConflictState !== null;

  useEffect(() => {
    const busy = isImporting || isSavingShift;
    document.body.classList.toggle('app--busy', busy);
    return () => {
      document.body.classList.remove('app--busy');
    };
  }, [isImporting, isSavingShift]);

  useEffect(() => {
    if (!isImporting) {
      return;
    }
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', preventUnload);
    return () => window.removeEventListener('beforeunload', preventUnload);
  }, [isImporting]);

  useEffect(() => {
    if (!isImporting) {
      return;
    }
    const keepFocusInImport = (event: KeyboardEvent) => {
      if (event.key === 'Tab' && !(event.target as HTMLElement).closest('[data-import-modal], [data-import-conflict]')) {
        event.preventDefault();
        document.querySelector<HTMLElement>('[data-import-conflict] button, [data-import-modal] [data-import-progress]')?.focus();
      }
    };
    document.querySelector<HTMLElement>('[data-import-conflict] button, [data-import-modal] [data-import-progress]')?.focus();
    document.addEventListener('keydown', keepFocusInImport, true);
    return () => document.removeEventListener('keydown', keepFocusInImport, true);
  }, [isImporting, hasImportConflict]);

  // Authenticated bootstrap: loads the org employees, picks the working
  // employee (self for EMPLOYEE role) and loads that employee's shifts.
  // Authenticated hydration is remote-only. Anonymous drafts are discarded
  // when crossing into an authenticated context.
  const hydrateAuthenticated = useCallback(async (nextSession: SessionInfo): Promise<void> => {
    const epoch = authEpochRef.current;
    // D-05 is a server-derived scope rule. Load areas first so an unassigned
    // PLANNER in an organization with active areas can render the explicit
    // blocked state instead of treating the expected employee-list 403 as a
    // dead session.
    const employeeUnlinked = nextSession.role === 'EMPLOYEE' && !nextSession.employeeId;
    let orgAreas: RemoteArea[];
    let orgEmployees: RemoteEmployee[];
    let plannerNeedsArea = false;
    if (nextSession.role === 'PLANNER') {
      // Planner employee access depends on active areas, so preserve this
      // order when deciding whether the roster endpoint is allowed.
      orgAreas = await listRemoteAreas();
      plannerNeedsArea = !nextSession.memberships
        .find((membership) => membership.organizationId === nextSession.organizationId)?.scopedAreaId
        && orgAreas.some((area) => area.active);
      orgEmployees = plannerNeedsArea ? [] : await listRemoteEmployees();
    } else {
      [orgAreas, orgEmployees] = await Promise.all([
        listRemoteAreas(),
        employeeUnlinked ? Promise.resolve([]) : listRemoteEmployees(),
      ]);
    }
    if (epoch !== authEpochRef.current) {
      return; // logged out (or session invalidated) while this was in flight
    }
    setEmployees(orgEmployees);
    setAreas(orgAreas);

    // Prefer keeping whatever employee was already selected (e.g. a
    // TeamImportModal import refresh, or a plain reload) as long as it's
    // still a valid active employee of THIS org's fresh roster — never a
    // stale id from a previous organization, since activeIds is always
    // scoped to orgEmployees just fetched for the current org.
    // Area context narrows the candidate pool the same way the team-bar
    // selector does: 1 active area ⇒ that area; 2+ ⇒ the chosen one.
    const getEmployeeAreaIds = (employee: RemoteEmployee) => (
      employee.areaIds && employee.areaIds.length > 0
        ? employee.areaIds
        : (employee.areaId ? [employee.areaId] : [])
    );
    const activeAreas = orgAreas.filter((area) => area.active);
    const selfEmp = nextSession.employeeId
      ? orgEmployees.find((employee) => employee.id === nextSession.employeeId) ?? null
      : null;
    const selfAreas = selfEmp
      ? activeAreas.filter((area) => getEmployeeAreaIds(selfEmp).includes(area.id))
      : [];
    const primarySelfAreaId = selfEmp?.areaId && activeAreas.some((area) => area.id === selfEmp.areaId)
      ? selfEmp.areaId
      : null;
    const effectiveAreaId = nextSession.role === 'EMPLOYEE'
      ? (selfAreas.length >= 2
        ? (selectedAreaIdRef.current && selfAreas.some((area) => area.id === selectedAreaIdRef.current)
          ? selectedAreaIdRef.current
          : (primarySelfAreaId ?? selfAreas[0].id))
        : (selfAreas[0]?.id ?? null))
      : (activeAreas.length === 1
        ? activeAreas[0].id
        : (activeAreas.length >= 2
          ? (selectedAreaIdRef.current === NO_AREA_FILTER
            ? null
            : (selectedAreaIdRef.current && activeAreas.some((area) => area.id === selectedAreaIdRef.current)
              ? selectedAreaIdRef.current
              : (primarySelfAreaId ?? activeAreas[0].id)))
          : null));
    const hydrateNoAreaFilter = nextSession.role !== 'EMPLOYEE'
      && activeAreas.length >= 2
      && selectedAreaIdRef.current === NO_AREA_FILTER;
    if (effectiveAreaId && nextSession.role !== 'EMPLOYEE') {
      setSelectedAreaId(effectiveAreaId);
    }
    const operationalEmployees = orgEmployees.filter((employee) => {
      const empAreas = getEmployeeAreaIds(employee);
      if (empAreas.length === 0) return true;
      return empAreas.some((areaId) => {
        const area = orgAreas.find((candidate) => candidate.id === areaId);
        return !area || area.active;
      });
    });
    const areaEmployees = hydrateNoAreaFilter
      ? operationalEmployees.filter((employee) => getEmployeeAreaIds(employee).length === 0)
      : nextSession.role === 'EMPLOYEE' || effectiveAreaId === null
      ? operationalEmployees
      : operationalEmployees.filter((employee) => getEmployeeAreaIds(employee).includes(effectiveAreaId));
    const activeIds = new Set(areaEmployees.filter((employee) => employee.status === 'active').map((employee) => employee.id));
    const previousSelection = selectedEmployeeIdRef.current;
    const initialEmployeeId = nextSession.role === 'EMPLOYEE'
      ? nextSession.employeeId
      : (previousSelection && activeIds.has(previousSelection)
        ? previousSelection
        : (nextSession.employeeId && activeIds.has(nextSession.employeeId)
          ? nextSession.employeeId
          : areaEmployees.find((employee) => employee.status === 'active')?.id ?? null));
    setSelectedEmployeeId(initialEmployeeId);

    if (!initialEmployeeId) {
      setShifts([]);
      setCalendarBootstrapLoading(false);
      setAuthResolved(true);
      return;
    }

    // Organization identity and roster are enough to use the workspace. Do
    // not keep navigation and team management behind the slower calendar API.
    setCalendarBootstrapLoading(true);
    setAuthResolved(true);
    const hydrateShiftsArea = hydrateNoAreaFilter ? NO_AREA_API_FILTER : effectiveAreaId;
    markShiftLoad(initialEmployeeId, hydrateShiftsArea);
    const remoteShifts = hydrateShiftsArea
      ? await loadRemoteShifts(initialEmployeeId, hydrateShiftsArea)
      : await loadRemoteShifts(initialEmployeeId);
    if (epoch !== authEpochRef.current) {
      return;
    }
    setShifts(remoteShifts);
    setCalendarBootstrapLoading(false);

    const formatProfileMigrationState = window.localStorage.getItem(FORMAT_PROFILE_MIGRATION_DONE_KEY);
    if (!formatProfileMigrationState && loadFormatProfiles().length > 0) {
      setFormatProfileMigrationOpen(true);
    }
  }, [markShiftLoad]);

  useEffect(() => {
    let cancelled = false;

    const hydrateShifts = async () => {
      try {
        const resolved = await (sessionBootstrapRef.current ??= fetchResolvedSession());
        if (cancelled) {
          return;
        }

        setSessionResolved(true);

        if (resolved) {
          clearAnonymousShiftDraft();
          setSession(resolved.session);
          setNeedsOrgChoice(resolved.needsOrgChoice);
          if (resolved.needsOrgChoice) {
            return;
          }
          try {
            await hydrateAuthenticated(resolved.session);
          } catch (error) {
            console.error('Failed to load remote shifts; refusing anonymous fallback', error);
            clearAnonymousShiftDraft();
            setSession(null);
            setShifts([]);
            navigate('/login');
          }
          return;
        }

        const nextShifts = await loadShifts();
        if (cancelled) {
          return;
        }

        setShifts(nextShifts);
        setCalendarBootstrapLoading(false);
        // First-run guide: only for genuinely new users (shouldShowOnboarding
        // silently completes the record for pre-existing users with shifts).
        if (shouldShowOnboarding(nextShifts.length)) {
          setIsOnboardingOpen(true);
        }
      } catch (error) {
        if (cancelled) {
          return;
        }
        setSessionResolved(true);
        // Authentication is unknown (network/5xx/invalid response). Do not
        // interpret that state as guest mode: anonymous local drafts must not
        // become visible while the session is unresolved.
        console.error('Session resolution failed; blocking workspace', error);
        authEpochRef.current += 1;
        setRequestOrganizationId(null);
        clearAnonymousShiftDraft();
        setSession(null);
        setNeedsOrgChoice(false);
        setEmployees([]);
        setAreas([]);
        setShifts([]);
        setCalendarBootstrapLoading(false);
        if (routeRef.current !== '/' && routeRef.current !== '/pricing' && routeRef.current !== '/accept-invitation') {
          navigate('/login');
        }
      } finally {
        // The /app shell stays behind a loading gate until the first session
        // resolution (and its hydration) settles — success, fallback or guest.
        if (!cancelled) {
          setAuthResolved(true);
        }
      }
    };

    void hydrateShifts();

    return () => {
      cancelled = true;
    };
  }, [hydrateAuthenticated]);

  const handleAuthenticated = useCallback(async (nextSession: SessionInfo) => {
    clearAnonymousShiftDraft();
    setSession(nextSession);
    setSessionResolved(true);
    // The guest first-run guide may already be scheduled from the pre-auth
    // hydration effect (it runs regardless of route); a real session
    // supersedes it — onboarding here is the org-choice flow, not the
    // local-import guide.
    setIsOnboardingOpen(false);
    if (!nextSession.organizationId) {
      // New user (zero memberships): show onboarding choice modal.
      setNeedsOrgChoice(true);
      return;
    }
    setNeedsOrgChoice(false);
    try {
      await hydrateAuthenticated(nextSession);
    } catch (error) {
      console.error('Failed to load remote data after login', error);
    }
  }, [hydrateAuthenticated]);

  const handleSwitchOrganization = useCallback(async (organizationId: string) => {
    const nextSession = await switchOrganization(organizationId);
    if (!nextSession || !nextSession.organizationId) {
      return;
    }
    clearAnonymousShiftDraft();
    setSession(nextSession);
    setNeedsOrgChoice(false);
    setShifts([]);
    // Org switch: the area context belongs to the previous organization.
    setAreas([]);
    setSelectedAreaId(null);
    try {
      await hydrateAuthenticated(nextSession);
    } catch (error) {
      console.error('Failed to load organization data', error);
    }
  }, [hydrateAuthenticated]);

  // Unified onboarding: creates the selected organization and OWNER
  // membership. Owner-to-Employee linking remains explicit and optional.
  const handleOnboarding = useCallback(async (input: OrganizationOnboardingInput) => {
    try {
      const result = await completeOnboarding(input);
      clearAnonymousShiftDraft();
      setSession(result.session);
      setNeedsOrgChoice(false);
      await hydrateAuthenticated(result.session);
      if (result.adminCredentials) {
        setAppFeedback({
          kind: 'security',
          message: `${t('onboardingChoice.adminCredentialsNotice')} ${result.adminCredentials.email} · ${result.adminCredentials.temporaryPassword}`,
        });
      }
    } catch (error) {
      console.error('Onboarding failed', error);
      throw error;
    }
  }, [hydrateAuthenticated, t]);

  /**
   * Single transition point into the unauthenticated state. Used by explicit
   * logout, by the global 401 handler (session invalidated elsewhere) and by
   * bfcache restores of a stale authenticated page. Deterministic: clear ALL
   * auth-scoped state, then land on the login screen — never an intermediate
   * "app shell with null user" state. Guest data in localStorage is
   * preserved: guest mode remains reachable via "continuar como invitado".
   */
  const resetToUnauthenticated = useCallback(async (loginEmailHint?: string) => {
    authEpochRef.current += 1;
    // Atomic transition: the auth-scoped state must COMMIT before the route
    // changes. Without flushSync, navigate()'s synchronous popstate dispatch
    // flushes the route update first (discrete-event priority), producing an
    // intermediate commit with (route=/login, session still set) — which the
    // authenticated-redirect effect above reads as "logged-in user on /login"
    // and bounces straight back to /app.
    flushSync(() => {
      setSession(null);
      setSessionResolved(true);
      setEmployees([]);
      setSelectedEmployeeId(null);
      setAreas([]);
      setSelectedAreaId(null);
      setNeedsOrgChoice(false);
      setIsEquipoOpen(false);
      setIsAuthOpen(false);
    });
    clearAnonymousShiftDraft();
    setShifts([]);
    navigate('/login', loginEmailHint ? `email=${encodeURIComponent(loginEmailHint)}` : undefined);
  }, []);

  const handleLogout = useCallback(async (loginEmailHint?: string) => {
    if (isImporting) {
      return;
    }
    let idpLogoutUrl: string | null = null;
    try {
      idpLogoutUrl = await logout();
    } catch (error) {
      // Server-side invalidation failed (offline, 5xx): the user intent is
      // still "leave", so the local transition happens regardless. A later
      // refresh legitimately restores the session in that case — it was
      // never invalidated server-side.
      console.error('Logout failed', error);
    }
    await resetToUnauthenticated(loginEmailHint);
    // Sessions opened with Anclora Identity also end the central session; the local sign-out above never waits for it.
    if (idpLogoutUrl) window.location.assign(idpLogoutUrl);
  }, [isImporting, resetToUnauthenticated]);

  // A 401 on any authenticated API call means the session died server-side
  // (expired, or invalidated from another tab/device): transition instead of
  // rendering a broken authenticated shell.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (sessionRef.current) {
        void resetToUnauthenticated();
      }
    });
    return () => setUnauthorizedHandler(null);
  }, [resetToUnauthenticated]);

  // Back/forward cache: restoring a page from bfcache brings back the
  // in-memory authenticated React state even though the cookie may already
  // be invalidated (e.g. logout happened after the page was cached).
  // Re-validate against the backend before trusting that restored state.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !sessionRef.current) {
        return;
      }
      void fetchSession().then((restored) => {
        if (!restored) {
          void resetToUnauthenticated();
        }
      });
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [resetToUnauthenticated]);

  // ------------------------------------------------------- area context
  // 0 active areas → no area UI at all; 1 → implicit context (text only);
  // 2+ → selectedAreaId (null = whole company for ADMIN/OWNER). Multi-area
  // EMPLOYEEs see a selector with ONLY their assigned areas (no combined view).
  const activeAreas = useMemo(() => areas.filter((area) => area.active), [areas]);
  const getEmpAreaIds = useCallback((employee: RemoteEmployee) => (
    employee.areaIds && employee.areaIds.length > 0
      ? employee.areaIds
      : (employee.areaId ? [employee.areaId] : [])
  ), []);
  const linkedSelfEmployee = session?.employeeId
    ? employees.find((employee) => employee.id === session.employeeId) ?? null
    : null;
  const selfEmployee = session?.role === 'EMPLOYEE' ? linkedSelfEmployee : null;
  const orderedActiveAreas = useMemo(() => {
    const primaryId = linkedSelfEmployee?.areaId ?? null;
    if (!primaryId) return activeAreas;
    const primary = activeAreas.find((area) => area.id === primaryId);
    if (!primary) return activeAreas;
    return [primary, ...activeAreas.filter((area) => area.id !== primaryId)];
  }, [activeAreas, linkedSelfEmployee]);
  const selfEmployeeAreas = useMemo(() => {
    if (!selfEmployee) return [];
    const empAreaIds = getEmpAreaIds(selfEmployee);
    return orderedActiveAreas.filter((area) => empAreaIds.includes(area.id));
  }, [selfEmployee, orderedActiveAreas, getEmpAreaIds]);
  const plannerScopedAreaId = session?.role === 'PLANNER'
    ? session.memberships.find((membership) => membership.organizationId === session.organizationId)?.scopedAreaId ?? null
    : null;
  const effectiveAreaId = session?.role === 'EMPLOYEE'
    ? (selfEmployeeAreas.length >= 2
      ? (selectedAreaId && selfEmployeeAreas.some((area) => area.id === selectedAreaId)
        ? selectedAreaId
        : (selfEmployee?.areaId && selfEmployeeAreas.some((area) => area.id === selfEmployee.areaId)
          ? selfEmployee.areaId
          : selfEmployeeAreas[0].id))
      : (selfEmployeeAreas[0]?.id ?? null))
    : (session?.role === 'PLANNER' && plannerScopedAreaId && activeAreas.some((area) => area.id === plannerScopedAreaId)
      ? plannerScopedAreaId
    : (orderedActiveAreas.length === 1
      ? orderedActiveAreas[0].id
      : (orderedActiveAreas.length >= 2
        ? (selectedAreaId === NO_AREA_FILTER
          ? null
          : (selectedAreaId && orderedActiveAreas.some((area) => area.id === selectedAreaId)
            ? selectedAreaId
            : orderedActiveAreas[0].id))
        : null)));
  // "(Sin áreas)": OWNER/ADMIN-only view of employees without any area assignment.
  const noAreaFilterActive = Boolean(session)
    && (session?.role === 'OWNER' || session?.role === 'ADMIN')
    && orderedActiveAreas.length >= 2
    && selectedAreaId === NO_AREA_FILTER;
  // Shifts/statistics are filtered by the shift's OWN area (historical truth):
  // "(Sin áreas)" asks for area_id IS NULL, never "every area".
  const shiftsAreaParam = noAreaFilterActive ? NO_AREA_API_FILTER : effectiveAreaId;
  // Historical roster for the area filter (OWNER/ADMIN): employees whose shifts
  // in the visible month belong to the selected area (or have no area), even if
  // their CURRENT assignments differ. Current membership alone would hide
  // legitimate historical shifts (e.g. pre-assignment shifts without area).
  const [historicalRoster, setHistoricalRoster] = useState<{ key: string; ids: Set<string> } | null>(null);
  const historicalRosterArea = session && (session.role === 'OWNER' || session.role === 'ADMIN') && !needsOrgChoice
    ? (noAreaFilterActive ? NO_AREA_API_FILTER : effectiveAreaId)
    : null;
  const rosterMonthFrom = `${currentYear}-${String(currentMonth + 1).padStart(2, '0')}-01`;
  const rosterMonthTo = `${currentYear}-${String(currentMonth + 1).padStart(2, '0')}-${String(new Date(currentYear, currentMonth + 1, 0).getDate()).padStart(2, '0')}`;
  const historicalRosterKey = historicalRosterArea ? `${historicalRosterArea}|${rosterMonthFrom}|${rosterMonthTo}` : null;
  useEffect(() => {
    if (!historicalRosterArea || !historicalRosterKey) return undefined;
    let cancelled = false;
    listRemoteEmployeeIdsWithShiftsInArea(historicalRosterArea, rosterMonthFrom, rosterMonthTo)
      .then((ids) => { if (!cancelled) setHistoricalRoster({ key: historicalRosterKey, ids: new Set(ids) }); })
      .catch(() => { if (!cancelled) setHistoricalRoster({ key: historicalRosterKey, ids: new Set() }); });
    return () => { cancelled = true; };
  }, [historicalRosterArea, historicalRosterKey, rosterMonthFrom, rosterMonthTo]);
  const historicalRosterIds = historicalRoster && historicalRoster.key === historicalRosterKey ? historicalRoster.ids : null;
  // While the month's historical roster is loading, the working employee is
  // not replaced (they may still be legitimately listed for the new month).
  const historicalRosterPending = Boolean(historicalRosterKey) && historicalRoster?.key !== historicalRosterKey;

  // Roster offered in the team-bar selector (ADMIN): narrowed to the area
  // when one is in context; the full org roster otherwise.
  const visibleEmployees = useMemo(
    () => {
      const operationalEmployees = employees.filter((employee) => {
        const empAreaIds = getEmpAreaIds(employee);
        if (empAreaIds.length === 0) return true;
        return empAreaIds.some((areaId) => {
          const area = areas.find((candidate) => candidate.id === areaId);
          return !area || area.active;
        });
      });
      const hasHistory = (employee: RemoteEmployee) => Boolean(historicalRosterIds?.has(employee.id));
      if (noAreaFilterActive) {
        return operationalEmployees.filter((employee) => getEmpAreaIds(employee).length === 0 || hasHistory(employee));
      }
      return session && session.role !== 'EMPLOYEE' && effectiveAreaId !== null
        ? operationalEmployees.filter((employee) => getEmpAreaIds(employee).includes(effectiveAreaId) || hasHistory(employee))
        : operationalEmployees;
    },
    [session, effectiveAreaId, noAreaFilterActive, employees, areas, getEmpAreaIds, historicalRosterIds],
  );
  const activeVisibleEmployees = useMemo(
    () => visibleEmployees.filter((employee) => employee.status === 'active'),
    [visibleEmployees],
  );

  const handleSelectEmployee = useCallback(async (employeeId: string) => {
    if (isImporting) {
      return;
    }
    setSelectedEmployeeId(employeeId);
    markShiftLoad(employeeId, shiftsAreaParam);
    setPendingShiftEmployeeId(employeeId);
    try {
      setShifts(shiftsAreaParam ? await loadRemoteShifts(employeeId, shiftsAreaParam) : await loadRemoteShifts(employeeId));
    } catch (error) {
      console.error('Failed to load employee shifts', error);
    } finally {
      setPendingShiftEmployeeId((current) => (current === employeeId ? null : current));
    }
  }, [isImporting, shiftsAreaParam, markShiftLoad]);

  useEffect(() => {
    if (selectedAreaId && selectedAreaId !== NO_AREA_FILTER && !activeAreas.some((area) => area.id === selectedAreaId)) {
      setSelectedAreaId(null);
    }
  }, [activeAreas, selectedAreaId]);

  useEffect(() => {
    if (!session || session.role === 'EMPLOYEE' || needsOrgChoice) {
      setEditableScheduleDates(new Set());
      return undefined;
    }
    if (!calendarReady) return undefined;
    let cancelled = false;
    void listRemoteScheduleVersions(effectiveAreaId).then((versions) => {
      if (cancelled) return;
      setScheduleVersions(versions);
      const dates = new Set<string>();
      for (const version of versions) {
        if (version.status !== 'DRAFT') continue;
        for (let cursor = version.periodStart; cursor <= version.periodEnd; cursor = shiftOperationalDate(cursor, 1)) {
          if (cursor >= getOperationalDate()) dates.add(cursor);
        }
      }
      setEditableScheduleDates(dates);
    }).catch(() => {
      if (!cancelled) { setEditableScheduleDates(new Set()); setScheduleVersions([]); }
    });
    return () => { cancelled = true; };
  }, [effectiveAreaId, needsOrgChoice, session, calendarReady]);

  // Keep the working employee consistent with the area context: when the
  // area changes (or an area is deactivated), a selected employee outside
  // the area is replaced by the first active one inside it — never kept
  // silently, or the calendar would show cross-area data.
  useEffect(() => {
    if (!session) return;
    if (session.role === 'EMPLOYEE') {
      if (session.employeeId && !isRecentShiftLoad(session.employeeId, shiftsAreaParam)) {
        markShiftLoad(session.employeeId, shiftsAreaParam);
        (shiftsAreaParam ? loadRemoteShifts(session.employeeId, shiftsAreaParam) : loadRemoteShifts(session.employeeId))
          .then(setShifts)
          .catch((error) => console.error('Failed to load employee shifts', error));
      }
      return;
    }
    const candidates = visibleEmployees.filter((employee) => employee.status === 'active');
    if (historicalRosterPending && selectedEmployeeId && !candidates.some((employee) => employee.id === selectedEmployeeId)) return;
    if (selectedEmployeeId && candidates.some((employee) => employee.id === selectedEmployeeId)) {
      if (isRecentShiftLoad(selectedEmployeeId, shiftsAreaParam)) return;
      markShiftLoad(selectedEmployeeId, shiftsAreaParam);
      (shiftsAreaParam ? loadRemoteShifts(selectedEmployeeId, shiftsAreaParam) : loadRemoteShifts(selectedEmployeeId))
        .then(setShifts)
        .catch((error) => console.error('Failed to load employee shifts', error));
      return;
    }
    const next = candidates[0]?.id ?? null;
    if (next === selectedEmployeeId) {
      if (!next) setShifts([]);
      return;
    }
    setSelectedEmployeeId(next);
    if (next) {
      markShiftLoad(next, shiftsAreaParam);
      setPendingShiftEmployeeId(next);
      (shiftsAreaParam ? loadRemoteShifts(next, shiftsAreaParam) : loadRemoteShifts(next))
        .then(setShifts)
        .catch((error) => console.error('Failed to load employee shifts', error))
        .finally(() => setPendingShiftEmployeeId((current) => (current === next ? null : current)));
    } else {
      setShifts([]);
    }
  }, [session, visibleEmployees, selectedEmployeeId, shiftsAreaParam, isRecentShiftLoad, markShiftLoad, historicalRosterPending]);

  /** Persist changes through the right backend: remote when authenticated,
   * localStorage for guests. */
  const persistChanges = useCallback(async (
    nextShifts: Shift[],
    changes: { upserts?: Shift[]; deleteIds?: string[]; importId?: string; confirmWholeDayOverride?: boolean },
  ): Promise<void> => {
    if (session && selectedEmployeeId) {
      await syncRemoteShifts(selectedEmployeeId, changes);
      return;
    }
    await syncShiftChanges(nextShifts, changes);
  }, [session, selectedEmployeeId]);

  // Fase 1.2A.1: an authenticated user landing on /login or /signup (e.g. via
  // back button) is sent straight to the app instead of seeing the form again.
  useEffect(() => {
    if (session && (route === '/login' || route === '/signup')) {
      navigate('/app');
    }
  }, [session, route]);

  // Fase 1.2A.2: post-login router. /app is one physical route that already
  // adapts by role; this only drives the page title from the same
  // contractual resolver (EMPLOYEE → Mis turnos, ADMIN → Equipo,
  // multi-org unresolved → org selector) so it stays a single source of truth.
  useEffect(() => {
    if (route !== '/app' || !session) {
      return;
    }
    document.title = POST_LOGIN_TITLES[resolvePostLoginDestination(session, needsOrgChoice)];
  }, [route, session, needsOrgChoice]);

  useEffect(() => {
    if (route === '/app/schedule' && session?.role === 'EMPLOYEE') {
      navigate('/app');
    }
  }, [route, session]);

  const monthDays = useMemo(() => getMonthDaysISO(currentYear, currentMonth), [currentYear, currentMonth]);

  const currentMonthShifts = useMemo(() => {
    const firstDay = monthDays[0];
    const lastDay = monthDays[monthDays.length - 1];
    return shifts.filter(s => s.date >= firstDay && s.date <= lastDay);
  }, [shifts, monthDays]);
  const currentYearShifts = useMemo(
    () => shifts.filter((shift) => shift.date.startsWith(`${currentYear}-`)),
    [shifts, currentYear],
  );
  const monthLabel = useMemo(() => `${tl('calendar.months')[currentMonth]} ${currentYear}`, [tl, currentMonth, currentYear]);
  const todayOperational = getOperationalDate();

  // Annual working-time targets are configured per employee AND per year and
  // only exist for backend sessions (local-first guests have no contract).
  const activeEmployeeId = session
    ? (session.role === 'EMPLOYEE' ? (session.employeeId ?? null) : (selectedEmployeeId ?? null))
    : null;
  // Temporal validity applies to NEW shifts only: in "(Sin áreas)" an employee
  // who currently belongs to an area keeps their historical no-area shifts
  // visible, but no new no-area shift can be created for them here.
  const activeEmployeeRecord = activeEmployeeId ? employees.find((employee) => employee.id === activeEmployeeId) ?? null : null;
  const noAreaCreateBlocked = noAreaFilterActive && Boolean(activeEmployeeRecord && getEmpAreaIds(activeEmployeeRecord).length > 0);
  // Planning DRAFT rows of the visible month for the working employee: read-only, never published shifts.
  const [draftShifts, setDraftShifts] = useState<Shift[]>([]);
  useEffect(() => {
    if (!session || session.role === 'EMPLOYEE' || needsOrgChoice || !activeEmployeeId) {
      setDraftShifts([]);
      return undefined;
    }
    if (!scheduleVersions || !employeeCalendarReady) return undefined;
    let cancelled = false;
    const firstDay = monthDays[0];
    const lastDay = monthDays[monthDays.length - 1];
    void (async () => {
      try {
        const versions = scheduleVersions
          .filter((version) => version.status === 'DRAFT' && version.periodEnd >= firstDay && version.periodStart <= lastDay);
        const snapshots = await Promise.all(versions.map((version) => loadRemoteScheduleSnapshot(version.scheduleId, version.id)));
        if (cancelled) return;
        const rows: Shift[] = [];
        for (const snapshot of snapshots) {
          for (const assignment of snapshot.assignments) {
            if (assignment.employeeId !== activeEmployeeId || assignment.date < firstDay || assignment.date > lastDay) continue;
            // A later manual calendar change contradicts it: it stays in the draft (planner) but is not a second current shift.
            if (assignment.staleAgainstCalendar) continue;
            rows.push({
              id: `draft:${assignment.id}`,
              date: assignment.date,
              startTime: assignment.startTime ?? '',
              endTime: assignment.endTime ?? '',
              shiftType: assignment.shiftType ?? null,
              countsAsWork: assignment.countsAsWork ?? null,
              location: assignment.location ?? '',
              origin: 'IMP',
              employeeId: assignment.employeeId,
              isDraft: true,
            });
          }
        }
        setDraftShifts(rows);
      } catch {
        if (!cancelled) setDraftShifts([]);
      }
    })();
    return () => { cancelled = true; };
  }, [session, needsOrgChoice, activeEmployeeId, monthDays, shifts, scheduleVersions, employeeCalendarReady]);
  // A draft that equals a shift already in the calendar is not shown twice.
  const calendarShifts = useMemo(() => {
    const key = (shift: Shift) => `${shift.date}|${shift.shiftType ?? ''}|${shift.startTime}|${shift.endTime}`;
    const existing = new Set(currentMonthShifts.map(key));
    return [...currentMonthShifts, ...draftShifts.filter((draft) => !existing.has(key(draft)))];
  }, [currentMonthShifts, draftShifts]);
  const [annualTargets, setAnnualTargets] = useState<RemoteAnnualTarget[]>([]);
  const [targetModalOpen, setTargetModalOpen] = useState(false);
  const [requestedDetailDate, setRequestedDetailDate] = useState<string | null>(null);
  const [requestedDetailNonce, setRequestedDetailNonce] = useState(0);
  const openDayDetail = useCallback((date: string) => {
    setRequestedDetailDate(date);
    setRequestedDetailNonce((value) => value + 1);
  }, []);
  const [statsOpen, setStatsOpen] = useState(false);
  const [reconciliationOpen, setReconciliationOpen] = useState(false);
  const [reconciliation, setReconciliation] = useState<ReconciliationWorklist | null>(null);
  const [reconciliationLoading, setReconciliationLoading] = useState(false);
  const [reconciliationFailed, setReconciliationFailed] = useState(false);
  const [reconciliationAttempt, setReconciliationAttempt] = useState(0);
  const [calendarDataVersion, setCalendarDataVersion] = useState(0);
  // Bumped during render (React's "adjust state on change" pattern), not in an
  // effect: the dependent loaders then see the new shifts and the new version
  // in the same commit instead of firing twice (once per commit).
  const [versionedShifts, setVersionedShifts] = useState(shifts);
  if (versionedShifts !== shifts) {
    setVersionedShifts(shifts);
    setCalendarDataVersion((value) => value + 1);
  }
  // DCF incidences and observations of the visible month (backend sessions only).
  const [annotations, setAnnotations] = useState<DayAnnotation[]>([]);
  const [annotationsVersion, setAnnotationsVersion] = useState(0);
  // Own pending vacation requests as a calendar overlay (employee viewing their own calendar; off unless VITE_TIME_OFF_ENABLED).
  const pendingTimeOff = usePendingTimeOff(session?.role === 'EMPLOYEE', currentYear);
  useEffect(() => {
    let cancelled = false;
    if (!session || !activeEmployeeId || needsOrgChoice) {
      setAnnotations([]);
      return undefined;
    }
    if (!employeeCalendarReady) return undefined;
    const first = monthDays[0];
    const last = monthDays[monthDays.length - 1];
    loadCalendarAnnotations(activeEmployeeId, first, last)
      .then((items) => { if (!cancelled) setAnnotations(items); })
      .catch(() => { if (!cancelled) setAnnotations([]); });
    return () => { cancelled = true; };
  }, [session, activeEmployeeId, needsOrgChoice, monthDays, annotationsVersion, calendarDataVersion, employeeCalendarReady]);

  useEffect(() => {
    let cancelled = false;
    if (!session || !activeEmployeeId || needsOrgChoice) {
      setReconciliation(null);
      return undefined;
    }
    if (!employeeCalendarReady) return undefined;
    setReconciliationLoading(true);
    setReconciliationFailed(false);
    loadReconciliation(activeEmployeeId, currentYear)
      .then((worklist) => { if (!cancelled) setReconciliation(worklist); })
      .catch(() => { if (!cancelled) { setReconciliation(null); setReconciliationFailed(true); } })
      .finally(() => { if (!cancelled) setReconciliationLoading(false); });
    return () => { cancelled = true; };
  }, [session, activeEmployeeId, currentYear, needsOrgChoice, calendarDataVersion, reconciliationAttempt, employeeCalendarReady]);
  const pendingReconciliationCount = reconciliation?.pendingCount ?? 0;
  useEffect(() => {
    // Nothing left to reconcile: the modal has nothing to show.
    if (reconciliationOpen && reconciliation && reconciliation.pendingCount === 0 && reconciliation.resolvedCount === 0) {
      setReconciliationOpen(false);
    }
  }, [reconciliationOpen, reconciliation]);
  useEffect(() => {
    let cancelled = false;
    if (!session || !activeEmployeeId || needsOrgChoice) {
      setAnnualTargets([]);
      return undefined;
    }
    if (!employeeCalendarReady) return undefined;
    loadAnnualTargets(activeEmployeeId)
      .then((targets) => { if (!cancelled) setAnnualTargets(targets); })
      .catch(() => { if (!cancelled) setAnnualTargets([]); });
    return () => { cancelled = true; };
  }, [session, activeEmployeeId, needsOrgChoice, employeeCalendarReady]);
  const currentYearTarget = useMemo(
    () => annualTargets.find((target) => target.year === currentYear) ?? null,
    [annualTargets, currentYear],
  );
  const canConfigureTarget = session?.role === 'OWNER' || session?.role === 'ADMIN';
  const activeEmployeeName = useMemo(
    () => employees.find((employee) => employee.id === activeEmployeeId)?.name ?? session?.user.displayName ?? '',
    [employees, activeEmployeeId, session],
  );

  const editingShift = useMemo(() =>
    shifts.find(s => s.id === editingShiftId) || null
  , [shifts, editingShiftId]);

  const [isRefreshingCalendar, setIsRefreshingCalendar] = useState(false);

  const refreshCalendarData = useCallback(async (employeeIdOverride?: string | null) => {
    setIsRefreshingCalendar(true);
    try {
      const activeEmpId = employeeIdOverride !== undefined
        ? employeeIdOverride
        : (selectedEmployeeId ?? (session?.role === 'EMPLOYEE' ? session.employeeId : null));

      if (session && activeEmpId) {
        const remoteShifts = shiftsAreaParam
          ? await loadRemoteShifts(activeEmpId, shiftsAreaParam)
          : await loadRemoteShifts(activeEmpId);
        setShifts(remoteShifts);
      } else if (!session) {
        const localShifts = await loadShifts();
        setShifts(localShifts);
      }

      if (session && session.role !== 'EMPLOYEE' && !needsOrgChoice) {
        try {
          const versions = await listRemoteScheduleVersions(effectiveAreaId);
          setScheduleVersions(versions);
          const dates = new Set<string>();
          for (const version of versions) {
            if (version.status !== 'DRAFT') continue;
            for (let cursor = version.periodStart; cursor <= version.periodEnd; cursor = shiftOperationalDate(cursor, 1)) {
              if (cursor >= getOperationalDate()) dates.add(cursor);
            }
          }
          setEditableScheduleDates(dates);
        } catch {
          // ignore schedule version refresh errors
        }

        try {
          // Badge = what THIS person can still decide (vacations and shift changes), not everything that exists.
          const page = await listRemoteApprovals({ kind: isTimeOffUiEnabled() ? 'ALL' : 'SHIFT_CHANGE', status: 'PENDING', limit: 100 });
          setPendingApprovalsCount(page.requests.filter((item) => isDecidable(item, session?.employeeId)).length);
        } catch {
          // ignore pending approvals refresh errors
        }
      }
    } catch (error) {
      console.error('Failed to refresh calendar data', error);
    } finally {
      setIsRefreshingCalendar(false);
    }
  }, [session, selectedEmployeeId, needsOrgChoice, effectiveAreaId, shiftsAreaParam]);

  // The sidebar/topbar badge must be right on load, not only after the first action: managers read what they can still decide.
  const managesRequests = Boolean(session && (session.role === 'PLANNER' || isAdminRole(session.role)));
  const sessionEmployeeId = session?.employeeId;
  useEffect(() => {
    if (!managesRequests || needsOrgChoice) {
      setPendingApprovalsCount(0);
      return undefined;
    }
    if (!calendarReady) return undefined;
    let cancelled = false;
    listRemoteApprovals({ kind: isTimeOffUiEnabled() ? 'ALL' : 'SHIFT_CHANGE', status: 'PENDING', limit: 100 })
      .then((page) => { if (!cancelled) setPendingApprovalsCount(page.requests.filter((item) => isDecidable(item, sessionEmployeeId)).length); })
      .catch(() => { /* the badge is a convenience; the inbox reports its own errors */ });
    return () => { cancelled = true; };
  }, [managesRequests, needsOrgChoice, sessionEmployeeId, calendarReady]);

  const prevRouteRef = useRef(route);
  useEffect(() => {
    if (prevRouteRef.current === '/app/schedule' && route === '/app') {
      void refreshCalendarData();
    }
    prevRouteRef.current = route;
  }, [route, refreshCalendarData]);

  const handleNavigate = (delta: number) => {
    if (isImporting) {
      return;
    }
    const d = new Date(currentYear, currentMonth + delta, 1);
    setCurrentYear(d.getFullYear());
    setCurrentMonth(d.getMonth());
  };

  const openRequestCenter = (tab: RequestCenterTab) => {
    if (isImporting) return;
    setRequestCenterTab(tab);
    setIsApprovalsOpen(true);
  };

  const toContextRow = (row: Shift): ContextRowInput => ({
    id: row.id,
    shiftType: getShiftType(row),
    startTime: row.startTime || null,
    endTime: row.endTime || null,
    countsAsWork: row.countsAsWork ?? null,
    effectiveState: row.effectiveState ?? 'EFFECTIVE',
    timeOffRequestId: row.timeOffRequestId ?? null,
  });

  const prepareContextualShift = (shift: Shift): { shift: Shift; employeeId: string; plan: ShiftContextPlan } | null => {
    if (!session || !['OWNER', 'ADMIN', 'PLANNER'].includes(session.role ?? '')) return null;
    if (shifts.some((row) => row.id === shift.id)) return null; // editing a row keeps the existing edit flow
    const employeeId = shift.employeeId ?? selectedEmployeeId;
    if (!employeeId) return null;
    const dayRows = shifts.filter((row) => !row.isDraft && row.date === shift.date && (row.employeeId ?? employeeId) === employeeId);
    const plan = planShiftContext({
      date: shift.date,
      existing: dayRows.map(toContextRow),
      incoming: { shiftType: getShiftType(shift), startTime: shift.startTime || null, endTime: shift.endTime || null, countsAsWork: shift.countsAsWork ?? null },
      role: session.role,
    });
    return plan ? { shift, employeeId, plan } : null;
  };

  const handleContextualConfirm = async ({ operation, targetId, reason }: ShiftContextConfirmation) => {
    if (!contextualShift) return;
    const { shift, employeeId, plan } = contextualShift;
    const incoming = { shiftType: getShiftType(shift), startTime: shift.startTime || null, endTime: shift.endTime || null };
    const target = plan.existing.find((row) => row.id === targetId) ?? null;
    setContextualError(null);
    try {
      await applyCalendarChangeRemote({
        employeeId,
        date: shift.date,
        changeType: changeTypeFor(shift.date, operation, incoming, target),
        reason,
        after: [incoming],
        supersedeShiftIds: operation === 'REPLACE' && targetId ? [targetId] : [],
        expectedEffectiveShiftIds: plan.existing.map((row) => row.id),
      });
      setContextualShift(null);
      setIsModalOpen(false);
      setEditingShiftId(null);
      setDraftShiftDate(null);
      setAppToast({ tone: 'success', message: t('shiftContext.saved') });
      void refreshCalendarData();
    } catch (error) {
      const code = error instanceof ApiError ? String(error.code ?? '') : '';
      if (code === 'DAY_CHANGED') {
        // The day moved under the dialog: drop the stale decision, reload and let the user save again with fresh data.
        setContextualShift(null);
        setAppFeedback({ kind: 'alert', message: t('shiftContext.errors.DAY_CHANGED') });
        void refreshCalendarData();
        return;
      }
      const known = ['PROTECTED_ABSENCE_DAY', 'PROTECTED_ABSENCE_OVERRIDE_FORBIDDEN'];
      setContextualError(known.includes(code) ? t(`shiftContext.errors.${code}`) : t('shiftContext.errors.generic'));
    }
  };

  const handleSaveShift = async (shift: Shift, confirmWholeDayOverride = false) => {
    if (isImporting || isSavingShift) {
      return;
    }
    if (session && !activeEmployeeId) {
      setAppFeedback({ kind: 'alert', message: t('employeeSelect.placeholder') });
      return;
    }
    const isExistingShift = shifts.some((row) => row.id === shift.id);
    const shiftToSave: Shift = isExistingShift
      ? shift
      : { ...shift, areaId: shift.areaId ?? effectiveAreaId ?? null };
    // A previous validation alert must not outlive the attempt that follows it.
    setAppFeedback((current) => (current?.kind === 'alert' ? null : current));
    if (!isHistoricalDate(shiftToSave.date) && !isAdminRole(session?.role)) {
      setAppFeedback({ kind: 'alert', message: t('shiftModal.historicalOnly') });
      return;
    }
    const conflict = findDomainShiftConflict(shifts, shiftToSave, locale);
    const incomingType = getShiftType(shiftToSave);
    if (getShiftTypeSemantics(incomingType).timed && !hasShiftTimes(shiftToSave)) {
      setAppFeedback({ kind: 'alert', message: t('conflicts.timedRequiresTimes') });
      return;
    }
    // A manager adding a NEW shift on a day that already has effective assignments chooses Sustituir / Añadir explicitly.
    const contextual = prepareContextualShift(shiftToSave);
    if (contextual) {
      setContextualError(null);
      setContextualShift(contextual);
      return;
    }
    if (conflict?.code === 'FULL_DAY_CONFLICT') {
      const canConfirmOverride = ['OWNER', 'ADMIN', 'PLANNER'].includes(session?.role ?? '')
        && getShiftTypeSemantics(incomingType).timed
        && !getShiftTypeSemantics(incomingType).exclusive;
      if (canConfirmOverride && !confirmWholeDayOverride) {
        setPendingWholeDayOverride({ shift: shiftToSave, fullDayType: getShiftType(conflict.existing) });
        return;
      }
      if (!canConfirmOverride || !confirmWholeDayOverride) {
        setAppFeedback({ kind: 'alert', message: conflict.message });
        return;
      }
    } else if (conflict) {
      setAppFeedback({ kind: 'alert', message: conflict.message });
      return;
    }

    const nextShifts = insertShift(shifts, shiftToSave);

    setAppOperation('saving-shift');
    try {
      await persistChanges(nextShifts, { upserts: [shiftToSave], confirmWholeDayOverride });
      setShifts(nextShifts);
      setIsModalOpen(false);
      setEditingShiftId(null);
      setDraftShiftDate(null);
      setAppToast({ tone: 'success', message: t('shiftModal.saveSuccess') });
      void refreshCalendarData();
    } catch (error) {
      console.error('Failed to persist shift', error);
      const fullDayType = error instanceof ApiError ? String(error.details?.fullDayType ?? '') : '';
      const message = error instanceof ApiError && error.code === 'OVERLAP'
        ? t('conflicts.overlap')
        : error instanceof ApiError && error.code === 'FULL_DAY_CONFLICT' && fullDayType === 'Vacaciones'
          ? t('conflicts.vacationFullDay')
          : error instanceof ApiError && error.code === 'FULL_DAY_CONFLICT' && fullDayType.toLowerCase() === 'baja'
            ? t('conflicts.leaveFullDay')
            : error instanceof ApiError && error.code === 'FULL_DAY_CONFLICT'
              ? t('conflicts.dayOffFullDay')
          : error instanceof ApiError && error.code === 'SHIFT_TIMES_REQUIRED'
            ? t('conflicts.timedRequiresTimes')
            : error instanceof ApiError && error.code === 'EMPLOYEE_AREA_MISMATCH'
              ? (error.details?.validFrom
                ? t('conflicts.saveErrors.EMPLOYEE_AREA_MISMATCH_SINCE', { validFrom: String(error.details.validFrom) })
                : t('conflicts.saveErrors.EMPLOYEE_AREA_MISMATCH'))
              : error instanceof ApiError && error.code && SHIFT_SAVE_ERROR_CODES.has(error.code)
                ? t(`conflicts.saveErrors.${error.code}`)
                : t('importConflict.saveShiftFailed');
      setAppFeedback({ kind: 'alert', message });
    } finally {
      setAppOperation('idle');
    }
  };

  const handleDeleteShift = async (id: string) => {
    if (isImporting || isSavingShift) {
      return;
    }
    const nextShifts = shifts.filter(s => s.id !== id);

    try {
      await persistChanges(nextShifts, { deleteIds: [id] });
      setShifts(nextShifts);
      setIsModalOpen(false);
      setEditingShiftId(null);
      setDraftShiftDate(null);
      void refreshCalendarData();
    } catch (error) {
      console.error('Failed to delete shift', error);
      setAppFeedback({ kind: 'alert', message: t('importConflict.deleteShiftFailed') });
    }
  };

  const handleEditShift = (id: string) => {
    if (isImporting) {
      return;
    }
    setDraftShiftDate(null);
    setEditingShiftId(id);
    setIsModalOpen(true);
  };

  const handleOpenAssociatedShift = (shiftId: string) => {
    if (isImporting) {
      return;
    }
    const associatedShift = shifts.find((shift) => shift.id === shiftId);
    setIsEmployeeRequestsOpen(false);
    setEmployeeRequestView('list');
    if (!associatedShift) {
      setAppFeedback({ kind: 'alert', message: t('employeeRequestStatus.shiftUnavailable') });
      return;
    }
    const shiftYear = Number(associatedShift.date.slice(0, 4));
    const shiftMonth = Number(associatedShift.date.slice(5, 7)) - 1;
    setCurrentYear(shiftYear);
    setCurrentMonth(shiftMonth);
    handleEditShift(shiftId);
  };

  const handleCreateShiftForDate = (date: string) => {
    if (isImporting) {
      return;
    }
    if (session && !activeEmployeeId) {
      setAppFeedback({ kind: 'alert', message: t('employeeSelect.placeholder') });
      return;
    }
    if (isHistoricalDate(date) || isAdminRole(session?.role)) {
      setEditingShiftId(null);
      setDraftShiftDate(date);
      setIsModalOpen(true);
      return;
    }
    navigate('/app/schedule', `date=${encodeURIComponent(date)}`);
  };

  const requestImportDecision = (existing: Shift, incoming: Shift) =>
    new Promise<'replace' | 'skip' | 'abort'>((resolve) => {
      setImportConflictState({ existing, incoming, resolve });
    });

  const requestImportResolution = (input: Omit<ImportResolutionState, 'resolve'>) =>
    new Promise<boolean>((resolve) => {
      setImportResolutionState({ ...input, resolve });
    });

  const markImportFailure = (failure: ImportFailure) => {
    importFailureRef.current = failure;
  };

  const persistImportFailure = async (failure: ImportFailure, retry: PendingImportRetry) => {
    setPendingImportRetry(retry);
    const attemptedCount = retry.newShifts.length;
    const outcome: ImportOutcomeReport = {
      ...failure,
      attemptedCount,
      createdShiftCount: 0,
      existingShiftCount: 0,
    };
    setImportResult(outcome);
    try {
      await createRemoteImport({
        fileName: retry.fileName ?? '',
        sourceFormat: retry.newShifts[0]?.sourceFormat ?? '',
        fileFingerprint: retry.fileFingerprint,
        employeeId: failure.blockingEmployeeId ?? null,
        periodYear: retry.targetPeriod.kind === 'single' ? retry.targetPeriod.year : null,
        periodMonth: retry.targetPeriod.kind === 'single' ? retry.targetPeriod.month : null,
        areaId: retry.areaId ?? null,
        importMode: 'individual',
        periodKind: retry.targetPeriod.kind,
        periodLabel: formatImportPeriodLabel(retry.targetPeriod, tl('calendar.months')),
        employeeCount: 1,
        shiftCount: attemptedCount,
        createdShiftCount: 0,
        existingShiftCount: 0,
        outcome: {
          status: failure.status,
          reason: failure.reason,
          blockingEmployeeId: failure.blockingEmployeeId ?? null,
          detail: { attemptedCount },
        },
      });
    } catch (error) {
      // The local result remains visible even if the history write itself is
      // unavailable; the failure is logged for later recovery rather than
      // replacing the useful, specific outcome with a generic alert.
      console.error('Failed to persist import outcome', error);
    }
  };

  /**
   * Authenticated import: resolves the parse identity against the org
   * employee directory (external id first, then normalized name).
   * - recognized → import under that employee;
   * - ambiguous → abort with explicit message (no silent matching);
   * - new → ADMIN may create the employee inline and continue.
   */
  const resolveImportEmployee = useCallback(async (
    selector?: { name: string; externalId: string; employeeId?: string },
    areaId?: string | null,
  ): Promise<RemoteEmployee | null> => {
    if (!session) {
      return null;
    }

    if (session.role === 'EMPLOYEE') {
      return employees.find((employee) => employee.id === session.employeeId) ?? null;
    }

    // Defence in depth: a PLANNER never reaches the administrative alta flow. An identity that is not already a
    // resolved employee inside its (server-scoped) roster is simply unavailable: no CTA, no failed-import record.
    if (session.role === 'PLANNER' && adminIndividualImport && !adminIndividualImport.employeeId && !selector?.employeeId) {
      setAppFeedback({ kind: 'alert', message: t('importModal.plannerEmployeeUnavailable') });
      return null;
    }

    // Explicitly resolved by the source-identity gate (mapping / canonical id / admin association): authoritative.
    if (selector?.employeeId) {
      const explicit = (await listRemoteEmployees().catch(() => employees)).find((employee) => employee.id === selector.employeeId) ?? null;
      if (explicit && explicit.status === 'active') return explicit;
    }

    const selected = employees.find((employee) => employee.id === selectedEmployeeId) ?? null;
    const name = (selector?.name ?? '').trim();
    const externalId = (selector?.externalId ?? '').trim();

    // An ADMIN's individual dispatch is anchored to the identity resolved
    // at detection time (adminIndividualImport.employeeId), never to
    // whatever the toolbar's employee selector currently shows — that can
    // be stale (e.g. still pointing at the previously viewed employee) when
    // the uploaded file's identity didn't match anyone. Trusting `selected`
    // here silently attributed shifts to the wrong employee (real
    // incident: an unregistered "Sebastián Pozo Mendoza" import landed on
    // whoever was selected in the toolbar). No match at detection time
    // means no employee to return — fall through to the explicit
    // resolution below, which for this path always ends in 'new' and is
    // blocked/offered for inline registration there, never silently reused.
    if (adminIndividualImport) {
      if (adminIndividualImport.employeeId) {
        // Recovery may return from EquipoModal immediately after its link
        // request while the parent hydration is still in flight. Re-read the
        // authoritative employee row so a just-linked employee is not
        // mistaken for the previous pending_access snapshot.
        const currentEmployees = await listRemoteEmployees().catch(() => employees);
        const matched = currentEmployees.find((employee) => employee.id === adminIndividualImport.employeeId) ?? null;
        if (matched) {
          if (matched.status === 'pending_access') {
            markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_PENDING_ACCESS', blockingEmployeeId: matched.id, blockingEmployeeName: matched.name });
            return null;
          }
          if (matched.status === 'inactive') {
            markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_INACTIVE', blockingEmployeeId: matched.id, blockingEmployeeName: matched.name });
            return null;
          }
          return matched;
        }
      }
    } else if (selected
      && (!name || name.toLowerCase() === selected.name.trim().toLowerCase())
      && (!externalId || externalId === (selected.externalEmployeeId ?? ''))) {
      // Identity untouched relative to the selected employee: no resolution needed.
      return selected;
    }

    const match = await matchRemoteEmployee({ name, externalId });

    if (match.kind === 'recognized') {
      return match.employees[0];
    }

    // Bloque E: an inactive existing employee is never silently reactivated
    // nor duplicated — ADMIN chooses explicitly; other roles are blocked.
    if (match.kind === 'recognized_inactive') {
      const matched = match.employees[0];
      const resolution = await resolveInactiveEmployeeMatch({
        employee: matched,
        role: session.role,
        confirmReactivate: () => requestImportResolution({
          title: t('team.reactivateEmployeeTitle'),
          description: t('team.reactivateEmployeeConfirm', { name: matched.name }),
          confirmLabel: t('team.reactivateEmployeeAction'),
          cancelLabel: t('importResult.close'),
        }),
      });
      if (resolution.kind === 'not_admin') {
        markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_INACTIVE', blockingEmployeeId: matched.id, blockingEmployeeName: matched.name });
        return null;
      }
      if (resolution.kind === 'kept_inactive') {
        markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_INACTIVE', blockingEmployeeId: matched.id, blockingEmployeeName: matched.name });
        return null;
      }
      setEmployees((current) => current.map((employee) => (employee.id === resolution.employee.id ? resolution.employee : employee)));
      return resolution.employee;
    }

    // pending_access: the employee exists (already or freshly registered)
    // but never got a user linked to them. Unlike recognized_inactive there
    // is no one-click reactivation — completing registration means adding
    // real access details in "Usuarios de la organización" — so this always
    // blocks the import rather than offering an inline resolution.
    if (match.kind === 'recognized_pending') {
      const matched = match.employees[0];
      markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_PENDING_ACCESS', blockingEmployeeId: matched?.id, blockingEmployeeName: matched?.name ?? name });
      return null;
    }

    if (match.kind === 'ambiguous') {
      markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_AMBIGUOUS', blockingEmployeeName: name });
      return null;
    }

    // kind === 'new': inline alta, never leaves the import flow. The new
    // employee inherits the import's area context (never a cross-area row).
    if (session.role === 'PLANNER') {
      setAppFeedback({ kind: 'alert', message: t('importModal.plannerEmployeeUnavailable') });
      return null;
    }
    const label = externalId ? `${name || externalId} (ID ${externalId})` : name;
    if (!name) {
      return null;
    }
    // A single-person auto-dispatch never imports straight onto a brand-new
    // identity — only ACTIVE employees may receive imported shifts (backend
    // enforces this too, see EMPLOYEE_NOT_ACTIVE). Offer a partial alta
    // (pending_access: name + external id only, no email) so the admin
    // doesn't have to leave this flow to start registering them, but this
    // import attempt still stops here — it resumes only after the admin
    // completes the registration in "Usuarios de la organización" and
    // re-runs the import.
    if (adminIndividualImport) {
      const shouldCreate = await requestImportResolution({
        title: t('team.createEmployeePartialTitle'),
        description: t('team.createEmployeePartialConfirm', { employee: label }),
        confirmLabel: t('team.createEmployeePartialAction'),
        cancelLabel: t('importResult.close'),
      });
      markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_UNKNOWN', blockingEmployeeName: label });
      if (shouldCreate) {
        try {
          const created = await createRemoteEmployee({ name, externalEmployeeId: externalId || undefined, areaId: areaId ?? undefined });
          setEmployees((current) => [...current, created]);
          markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_PENDING_ACCESS', blockingEmployeeId: created.id, blockingEmployeeName: label });
        } catch (error) {
          console.error('Failed to create partial employee from single-import flow', error);
          markImportFailure({ status: 'failed', reason: 'SYSTEM_ERROR', blockingEmployeeName: label });
        }
      }
      return null;
    }
    const shouldCreate = await requestImportResolution({
      title: t('team.createEmployeeTitle'),
      description: t('team.createEmployeeConfirm', { employee: label }),
      confirmLabel: t('team.createEmployeeAction'),
      cancelLabel: t('importResult.close'),
    });
    if (!shouldCreate) {
      markImportFailure({ status: 'blocked', reason: 'EMPLOYEE_UNKNOWN', blockingEmployeeName: label });
      return null;
    }
    const created = await createRemoteEmployee({ name, externalEmployeeId: externalId || undefined, areaId: areaId ?? undefined });
    setEmployees((current) => [...current, created]);
    return created;
  }, [session, employees, selectedEmployeeId, adminIndividualImport, t]);

  const handleConfirmImport = async (
    newShifts: Shift[],
    targetPeriod: ImportPeriod,
    selector?: { name: string; externalId: string; employeeId?: string },
    areaId?: string | null,
    fileName?: string,
    fileFingerprint?: string,
    selfImportSummary?: SelfImportSummary,
    futureImportDecision: FutureImportDecision = 'historical-only',
    importSource?: ImportSourceInfo,
  ): Promise<boolean> => {
    // Defense in depth: the modal disables guest confirmation, and the
    // controller also fails closed so a stale event cannot write locally.
    if (!session) {
      clearAnonymousShiftDraft();
      return false;
    }
    const selfImportDetail = selfImportSummary ? {
      totalRows: selfImportSummary.totalRows,
      ownRows: selfImportSummary.ownRows,
      ignoredRows: selfImportSummary.ignoredRows,
      unidentifiedRows: selfImportSummary.unidentifiedRows,
      futureOwnRows: selfImportSummary.futureOwnRows,
    } : null;
    if (session.role === 'EMPLOYEE' && selfImportSummary && selfImportSummary.ownRows === 0) {
      const outcome: ImportOutcomeReport = {
        status: 'blocked',
        reason: selfImportSummary.identityAmbiguous ? 'EMPLOYEE_AMBIGUOUS' : 'SELF_IDENTITY_NOT_FOUND',
        attemptedCount: selfImportSummary.totalRows,
        createdShiftCount: 0,
        existingShiftCount: 0,
        outcomeDetail: selfImportDetail,
      };
      setImportResult(outcome);
      try {
        await createRemoteImport({
          fileName: fileName ?? '',
          sourceFormat: newShifts[0]?.sourceFormat ?? 'csv',
          fileFingerprint,
          employeeId: session.employeeId,
          periodYear: targetPeriod.kind === 'single' ? targetPeriod.year : null,
          periodMonth: targetPeriod.kind === 'single' ? targetPeriod.month : null,
          employeeCount: 0,
          shiftCount: selfImportSummary.totalRows,
          outcome: {
            status: 'blocked',
            reason: selfImportSummary.identityAmbiguous ? 'EMPLOYEE_AMBIGUOUS' : 'SELF_IDENTITY_NOT_FOUND',
            detail: selfImportDetail ?? undefined,
          },
        });
      } catch (error) {
        console.error('Failed to persist self-import identity outcome', error);
      }
      return false;
    }
    // Authenticated mode: resolve the target employee first; switching the
    // working set keeps each employee's calendar isolated.
    let importId: string | undefined;
    let targetEmployeeId = selectedEmployeeId;
    if (session) {
      importFailureRef.current = null;
      let targetEmployee: RemoteEmployee | null;
      try {
        targetEmployee = await resolveImportEmployee(selector, areaId);
      } catch (error) {
        console.error('Failed to resolve import employee', error);
        markImportFailure({ status: 'failed', reason: 'SYSTEM_ERROR' });
        const failure = importFailureRef.current;
        if (failure) await persistImportFailure(failure, {
          newShifts,
          targetPeriod,
          selector,
          areaId,
          fileName,
          fileFingerprint,
        });
        return false;
      }
      if (!targetEmployee) {
        if (importFailureRef.current) {
          await persistImportFailure(importFailureRef.current, {
            newShifts,
            targetPeriod,
            selector,
            areaId,
            fileName,
            fileFingerprint,
          });
        }
        return false;
      }

      // Area-scoped import: a matched employee belonging to a DIFFERENT area
      // is never imported silently — explicit "import anyway" or cancel.
      // Org-scoped imports (no area selected) never mismatch.
      const mismatch = findAreaMismatch(targetEmployee, areaId, areas);
      if (mismatch) {
        const importAnyway = await requestImportResolution({
          title: t('team.areaMismatchTitle'),
          description: t('team.areaMismatchConfirm', {
            name: mismatch.employeeName,
            employeeArea: mismatch.employeeAreaName,
            targetArea: mismatch.targetAreaName,
          }),
          confirmLabel: t('team.areaMismatchAction'),
          cancelLabel: t('importResult.close'),
        });
        if (!importAnyway) {
          const failure = {
            status: 'blocked' as const,
            reason: 'AREA_MISMATCH_DECLINED',
            blockingEmployeeId: targetEmployee.id,
            blockingEmployeeName: targetEmployee.name,
          };
          await persistImportFailure(failure, {
            newShifts,
            targetPeriod,
            selector,
            areaId,
            fileName,
            fileFingerprint,
          });
          return false;
        }
      }

      targetEmployeeId = targetEmployee.id;

    }

    // Source-identified imports always reread the document employee's
    // calendar. The dashboard filter is context only; a failed GET must not
    // turn an unknown snapshot into an empty calendar and produce duplicate writes.
    let snapshot: Shift[];
    try {
      snapshot = importSource?.system && importSource.identifier
        ? await loadRemoteShifts(targetEmployeeId ?? '')
        : targetEmployeeId === selectedEmployeeId
          ? [...shifts]
          : await loadRemoteShifts(targetEmployeeId ?? '');
    } catch (error) {
      console.error('Failed to load import target calendar', error);
      setAppFeedback({ kind: 'alert', message: t('importModal.targetCalendarLoadFailed') });
      return false;
    }
    const normalizedIncoming = newShifts.map(normalizeShift);
    const selfImportCutoff = getOperationalDate();
    const temporalSplit = splitImportByOperationalDate(normalizedIncoming, selfImportCutoff);
    const schedulingIncoming = temporalSplit.future;
    const historicalIncoming = temporalSplit.historical;
    const eligibleIncoming = historicalIncoming;
    const excludedSchedulingCount = schedulingIncoming.length > 0 && (
      session.role === 'EMPLOYEE' || futureImportDecision === 'historical-only'
    ) ? schedulingIncoming.length : 0;
    // Mixed planning imports use the server reconciliation endpoint so historical differences remain proposals.
    const usesSmartServerReconciliation = session.role !== 'EMPLOYEE'
      && futureImportDecision !== 'historical-only'
      && schedulingIncoming.length > 0;
    const classified = await classifyHistoricalIncoming({
      incoming: eligibleIncoming,
      snapshot,
      smartServerReconciliation: usesSmartServerReconciliation,
      requestDecision: requestImportDecision,
    });
    if (classified.aborted) {
      setShifts(snapshot);
      return false;
    }
    const { upserts, deleteIds, identicalIncoming, serverReconciledHistorical, working } = classified;
    const identicalCount = identicalIncoming.length;

    // DCF incidences / observations travel with the rows of the document (not only with the rows that were new).
    const annotationItems = normalizedIncoming.flatMap((shift) => (shift.annotations ?? []).map((annotation) => ({
      date: shift.date, kind: annotation.kind, text: annotation.text, startTime: annotation.startTime ?? null, endTime: annotation.endTime ?? null,
    })));
    const persistAnnotations = async (employeeId: string, forImportId?: string | null) => {
      if (annotationItems.length === 0) return;
      try {
        await saveImportAnnotations({ employeeId, importId: forImportId ?? null, sourceKind: importSource?.kind ?? null, items: annotationItems });
        setAnnotationsVersion((value) => value + 1);
      } catch (error) {
        console.error('Failed to persist import annotations', error);
        setAppFeedback({ kind: 'alert', message: t('annotations.saveFailed') });
      }
    };

    // A repeated document with no changes is a no-op. Tell the user clearly
    // and do not create another Import record or send an empty write request.
    // This also protects the flow when a second import is started after the
    // first one has already finished.
    const futureUpserts = session.role !== 'EMPLOYEE' && futureImportDecision !== 'historical-only'
      ? schedulingIncoming
      : [];
    // Future rows accepted for planning are still work to do even when every historical row already exists.
    if (upserts.length === 0 && futureUpserts.length === 0 && (identicalCount > 0 || excludedSchedulingCount > 0)) {
      if (excludedSchedulingCount > 0) {
        const reason = session.role === 'EMPLOYEE' ? 'SELF_FUTURE_ROWS_EXCLUDED' : 'FUTURE_ROWS_NOT_CONFIRMED';
        const outcome: ImportOutcomeReport = {
          status: 'partial',
          reason,
          attemptedCount: normalizedIncoming.length,
          createdShiftCount: 0,
          existingShiftCount: identicalCount,
          outcomeDetail: { ...(selfImportDetail ?? {}), futureRows: excludedSchedulingCount, futureOwnRows: session.role === 'EMPLOYEE' ? excludedSchedulingCount : undefined },
        };
        setImportResult(outcome);
        await createRemoteImport({
          fileName: fileName ?? '',
          sourceFormat: newShifts[0]?.sourceFormat ?? 'csv',
          fileFingerprint,
          employeeId: targetEmployeeId,
          periodYear: targetPeriod.kind === 'single' ? targetPeriod.year : null,
          periodMonth: targetPeriod.kind === 'single' ? targetPeriod.month : null,
          shiftCount: normalizedIncoming.length,
          createdShiftCount: 0,
          existingShiftCount: identicalCount,
          outcome: { status: 'partial', reason, detail: outcome.outcomeDetail ?? undefined },
        }).catch((error) => console.error('Failed to persist self-import future outcome', error));
        return false;
      }
      await persistAnnotations(targetEmployeeId ?? selectedEmployeeId ?? '', importId);
      setAppToast({ tone: 'review', message: t('importModal.alreadyImported', { count: identicalCount }) });
      return false;
    }

    const historicalUpserts = upserts;
    const requiresPlanningImport = futureUpserts.length > 0;

    if (session.role === 'EMPLOYEE' && futureUpserts.length > 0 && upserts.length === 0) {
      const outcome: ImportOutcomeReport = {
        status: 'partial',
        reason: 'SELF_FUTURE_ROWS_EXCLUDED',
        attemptedCount: normalizedIncoming.length,
        createdShiftCount: 0,
        existingShiftCount: 0,
        outcomeDetail: { ...(selfImportDetail ?? {}), futureOwnRows: futureUpserts.length, futureRows: futureUpserts.length },
      };
      setImportResult(outcome);
      await createRemoteImport({
        fileName: fileName ?? '',
        sourceFormat: newShifts[0]?.sourceFormat ?? 'csv',
        fileFingerprint,
        employeeId: targetEmployeeId,
        periodYear: targetPeriod.kind === 'single' ? targetPeriod.year : null,
        periodMonth: targetPeriod.kind === 'single' ? targetPeriod.month : null,
        shiftCount: normalizedIncoming.length,
        createdShiftCount: 0,
        existingShiftCount: 0,
        outcome: { status: 'partial', reason: 'SELF_FUTURE_ROWS_EXCLUDED', detail: outcome.outcomeDetail ?? undefined },
      }).catch((error) => console.error('Failed to persist self-import future outcome', error));
      return false;
    }

    // The import record represents a write, so register it only after the
    // duplicate/conflict reconciliation has produced actual upserts.
    // FUTURE/MIXED is registered by the single transactional endpoint below;
    // creating its history row here would break all-or-nothing semantics.
    if (session && upserts.length > 0 && !importId && !requiresPlanningImport) {
      try {
        const created = await createRemoteImport({
          fileName: fileName ?? '',
          sourceFormat: newShifts[0]?.sourceFormat ?? '',
          fileFingerprint,
          employeeId: targetEmployeeId,
          periodYear: targetPeriod.kind === 'single' ? targetPeriod.year : null,
          periodMonth: targetPeriod.kind === 'single' ? targetPeriod.month : null,
          areaId: areaId ?? null,
          importMode: 'individual',
          periodKind: targetPeriod.kind,
          periodLabel: formatImportPeriodLabel(targetPeriod, tl('calendar.months')),
          employeeCount: 1,
          shiftCount: normalizedIncoming.length,
          createdShiftCount: upserts.length,
          existingShiftCount: identicalCount,
          outcome: excludedSchedulingCount > 0
            ? {
              status: 'partial',
              reason: session.role === 'EMPLOYEE' ? 'SELF_FUTURE_ROWS_EXCLUDED' : 'FUTURE_ROWS_NOT_CONFIRMED',
              detail: { ...(selfImportDetail ?? {}), futureRows: excludedSchedulingCount, futureOwnRows: session.role === 'EMPLOYEE' ? excludedSchedulingCount : undefined },
            }
            : undefined,
        });
        importId = created.id;
      } catch (error) {
        console.error('Failed to register import', error);
      }
    }

    // Shared "the import actually landed" tail — must run whenever a
    // reconciliation comes back PASS, whether that's discovered on the
    // happy path or re-derived in the catch block below after a request
    // that rejected but still committed server-side.
    const applySuccessTail = (nextShifts = working) => {
      setShifts(nextShifts);
      const visiblePeriod = targetPeriod.kind === 'single'
        ? targetPeriod
        : targetPeriod.periods[0] ?? { month: currentMonth, year: currentYear };
      setCurrentYear(visiblePeriod.year);
      setCurrentMonth(visiblePeriod.month);
      setIsImportOpen(false);
      setOnboardingFile(null);
      // TTFV funnel endpoint + onboarding completion on the first real import.
      trackTtfvEvent('import_confirmed');
      if (!loadOnboarding().completed) {
        completeOnboardingGuide();
      }
      void refreshCalendarData(targetEmployeeId);
    };

    try {
      if (session && targetEmployeeId) {
        if (requiresPlanningImport) {
          const futureResult = await confirmRemoteFutureImport({
            fileName: fileName ?? '',
            sourceFormat: newShifts[0]?.sourceFormat ?? '',
            fileFingerprint: fileFingerprint ?? '',
            employeeId: targetEmployeeId,
            shifts: [...historicalUpserts, ...identicalIncoming, ...serverReconciledHistorical, ...futureUpserts].map((shift) => ({ ...shift, employeeId: targetEmployeeId, areaId: areaId ?? null })),
            deleteIds,
            periodYear: targetPeriod.kind === 'single' ? targetPeriod.year : null,
            periodMonth: targetPeriod.kind === 'single' ? targetPeriod.month : null,
            areaId: areaId ?? null,
            importMode: 'individual',
            periodKind: targetPeriod.kind,
            periodLabel: formatImportPeriodLabel(targetPeriod, tl('calendar.months')),
            futureConsent: futureImportDecision === 'historical-and-auto-publish' ? 'historical-and-auto-publish' : 'historical-and-plan',
            weekStart: getPlannerWeekStartPreference(),
            sourceKind: importSource?.kind,
            sourceSystem: importSource?.system ?? null,
            sourceIdentifier: importSource?.identifier ?? null,
            annotations: annotationItems,
          });
          // The server reconciles the document against the company plan and the effective calendar (it may keep a
          // local override or park a discrepancy for review), so the row-by-row client check no longer applies here.
          const reconciliation = null as ReconciliationReport | null;
          if (reconciliation?.status === 'FAIL') {
            console.error('Mixed import reconciliation FAILED', { ...futureResult, employeeId: targetEmployeeId, reconciliation });
            setImportResult(reconciliation);
            return false;
          }
          const persistedFutureCount = futureResult.future.createdAssignmentCount
            + futureResult.future.existingAssignmentCount;
          // Future rows the calendar already held are recognised, not re-created: only genuinely new ones get drafts.
          const expectedNewFuture = futureUpserts.filter((shift) => !snapshot.some((existing) => existing.date === shift.date && fingerprintShift(existing).full === fingerprintShift(shift).full)).length;
          if (persistedFutureCount < expectedNewFuture) {
            setAppFeedback({ kind: 'alert', message: t('importConflict.importSaveFailed') });
            return false;
          }
          if (futureResult.plan?.autoPublished) {
            // Automatic publication: the weeks are already live, so there is nothing to review — a short notice, no modal.
            const draftWeeks = futureResult.future.draftWeekCount ?? 0;
            setAppToast({
              tone: 'success',
              message: t(draftWeeks > 0 ? 'importModal.autoPublishedToastWithDrafts' : 'importModal.autoPublishedToast', {
                count: futureResult.future.publishedShiftCount,
                weeks: futureResult.future.publishedWeekCount,
                drafts: draftWeeks,
              }),
            });
          } else setImportResult({
            status: 'COMPLETED',
            historical: {
              submittedCount: historicalUpserts.length,
              persistedCount: futureResult.historical.persistedCount,
              existingCount: identicalCount,
            },
            future: {
              submittedCount: futureUpserts.length,
              createdAssignmentCount: futureResult.future.createdAssignmentCount,
              existingAssignmentCount: futureResult.future.existingAssignmentCount,
              affectedWeekCount: futureResult.future.affectedWeekCount,
              publishedWeekCount: futureResult.future.publishedWeekCount,
              publishedShiftCount: futureResult.future.publishedShiftCount,
              publicationResults: futureResult.future.publicationResults,
              draftWeekCount: futureResult.future.draftWeekCount,
              retained: futureResult.future.retained,
            },
            duplicate: futureResult.duplicate ?? null,
            plan: futureResult.plan,
          });
          if (targetEmployeeId !== selectedEmployeeId) {
            setSelectedEmployeeId(targetEmployeeId);
          }
          const localHistoricalWorking = working.filter(
            (shift) => !futureUpserts.some((incoming) => incoming.id === shift.id),
          );
          applySuccessTail(localHistoricalWorking);
          return true;
        }

        const { saved } = await syncRemoteShifts(targetEmployeeId, { upserts, deleteIds, importId });
        const reconciliation = reconcileImport(upserts, saved);
        if (reconciliation.status === 'FAIL') {
          console.error('Import reconciliation FAILED: expected != persisted', { importId, employeeId: targetEmployeeId, ...reconciliation });
          if (importId) {
            await updateRemoteImportOutcome({
              id: importId,
              status: reconciliation.matchedCount > 0 ? 'partial' : 'failed',
              reason: 'SYSTEM_ERROR',
              detail: {
                attemptedCount: reconciliation.expectedCount,
                persistedCount: reconciliation.persistedCount,
                matchedCount: reconciliation.matchedCount,
              },
              createdShiftCount: reconciliation.matchedCount,
              existingShiftCount: identicalCount,
            }).catch((outcomeError) => console.error('Failed to update import outcome', outcomeError));
          }
          setImportResult(reconciliation);
          return false;
        }
        if (upserts.length > 0) {
          if (excludedSchedulingCount > 0) {
            setImportResult({
              status: 'partial',
              reason: session.role === 'EMPLOYEE' ? 'SELF_FUTURE_ROWS_EXCLUDED' : 'FUTURE_ROWS_NOT_CONFIRMED',
              attemptedCount: normalizedIncoming.length,
              createdShiftCount: reconciliation.matchedCount,
              existingShiftCount: identicalCount,
              outcomeDetail: { ...(selfImportDetail ?? {}), futureRows: excludedSchedulingCount, futureOwnRows: session.role === 'EMPLOYEE' ? excludedSchedulingCount : undefined },
            });
          } else {
            setImportResult(reconciliation);
          }
        }
        if (targetEmployeeId !== selectedEmployeeId) {
          setSelectedEmployeeId(targetEmployeeId);
        }
      } else {
        // Unreachable because anonymous confirmation is rejected above.
        throw new Error('Authenticated session required for import persistence');
      }
      await persistAnnotations(targetEmployeeId, importId);
      applySuccessTail();
      return true;
    } catch (error) {
      console.error('Failed to persist imported shifts', error);
      if (requiresPlanningImport) {
        if (error instanceof ApiError && error.code === 'FUTURE_IMPORT_REQUIRES_PLANNING') {
          setAppFeedback({ kind: 'alert', message: t('importConflict.futurePlanningRequired') });
        } else {
          setAppFeedback({ kind: 'alert', message: t('importConflict.importSaveFailed') });
        }
        // The server endpoint is one transaction: an error means the
        // history, draft and assignments were all rolled back. Do not run
        // the historical recovery path, which could misrepresent a partial
        // mixed import as successful.
        return false;
      }
      // A mid-batch failure (e.g. a plan-limit check tripping on shift N of
      // M) can leave 1..N-1 already committed server-side even though this
      // call rejected — telling the user "nothing was saved" here would
      // itself be a silent-loss lie. Re-read what's actually on the server
      // and reconcile against that, instead of assuming zero effect.
      if (session && targetEmployeeId) {
        try {
          const persistedNow = await loadRemoteShifts(targetEmployeeId);
          const reconciliation = reconcileImport(upserts, persistedNow);
          if (importId && reconciliation.status === 'FAIL') {
            await updateRemoteImportOutcome({
              id: importId,
              status: reconciliation.matchedCount > 0 ? 'partial' : 'failed',
              reason: 'SYSTEM_ERROR',
              detail: {
                attemptedCount: reconciliation.expectedCount,
                persistedCount: reconciliation.persistedCount,
                matchedCount: reconciliation.matchedCount,
              },
              createdShiftCount: reconciliation.matchedCount,
              existingShiftCount: identicalCount,
            }).catch((outcomeError) => console.error('Failed to update import outcome', outcomeError));
          }
          setImportResult(reconciliation);
          if (reconciliation.status === 'PASS') {
            // The request that "failed" actually landed everything server-side
            // (e.g. a lost response after a committed write) — the calendar,
            // TTFV tracking and onboarding must reflect that real success,
            // not the client-side exception.
            if (targetEmployeeId !== selectedEmployeeId) {
              setSelectedEmployeeId(targetEmployeeId);
            }
            applySuccessTail();
            return true;
          }
        } catch (verifyError) {
          console.error('Failed to verify partial import state after a save error', verifyError);
          setAppFeedback({ kind: 'alert', message: t('importConflict.importSaveFailed') });
        }
      } else {
        setAppFeedback({ kind: 'alert', message: t('importConflict.importSaveFailed') });
      }
      return false;
    }
  };

  useEffect(() => {
    if (!authResolved || route !== '/app/schedule') {
      return;
    }
    if (!session) {
      navigate('/login');
    } else if (session.role === 'EMPLOYEE' || needsOrgChoice) {
      navigate('/app');
    }
  }, [authResolved, needsOrgChoice, route, session]);

  if (legalPath === 'privacy' || legalPath === 'terms' || legalPath === 'legal') {
    return (
      <>
        <LegalPage kind={legalPath} />
        <CookieConsent />
      </>
    );
  }

  // Invitation links are public and must not be intercepted by the regular
  // login gate while the recipient is completing account activation.
  if (route === '/accept-invitation') {
    // The invited account may activate while a DIFFERENT identity is signed
    // in on this same browser (session-conflict case): switching accounts is
    // a real logout, so it goes through the same client-state teardown as
    // the normal logout button, then lands on /login with the invited email
    // prefilled (never its password).
    return <AcceptInvitationScreen onSwitchAccount={(email) => void handleLogout(email)} />;
  }

  // Auth screen is a full-screen route-like surface (contract: no dashboard
  // chrome behind it).
  if (isAuthOpen && !session) {
    return (
      <>
        <AuthScreen
          onAuthenticated={handleAuthenticated}
          onContinueAsGuest={() => setIsAuthOpen(false)}
          onClose={() => setIsAuthOpen(false)}
        />
        <CookieConsent />
      </>
    );
  }

  // Fase 1.2A.1: public routing surfaces. /app (dashboard) still allows the
  // guest local-first flow when there's no session — the hard anonymous gate
  // is a Fase 1.2H decision, not implemented here.
  if (route === '/') {
    return (
      <>
        <LandingPage isAuthenticated={sessionResolved ? Boolean(session) : null} />
        <CookieConsent />
      </>
    );
  }

  if (route === '/pricing') {
    return (
      <>
        <PricingPage isAuthenticated={sessionResolved ? Boolean(session) : null} />
        <CookieConsent />
      </>
    );
  }

  if ((route === '/login' || route === '/signup') && !session) {
    // Session restore is still in flight: `session === null` here does NOT
    // mean "anonymous". Rendering AuthScreen now would flash the login form
    // for already-authenticated users (landing CTA → /login → restore lands
    // → redirect to /app). Show the same resolving surface as /app instead.
    if (!authResolved) {
      return (
        <>
          <div className="container" role="status" style={{ padding: '48px 16px', color: 'var(--text-muted)' }}>
            {t('common.loading')}
          </div>
          <CookieConsent />
        </>
      );
    }
    return (
      <>
        <AuthScreen
          initialMode={route === '/signup' ? 'register' : 'login'}
          onAuthenticated={(nextSession) => {
            void handleAuthenticated(nextSession);
            navigate('/app');
          }}
          onContinueAsGuest={() => navigate('/app')}
          onClose={() => navigate('/')}
        />
        <CookieConsent />
      </>
    );
  }

  // Fase 1.2D: password recovery. Reachable regardless of session state
  // (a logged-in-elsewhere user may still follow a reset link).
  if (route === '/forgot-password') {
    return (
      <>
        <ForgotPasswordScreen />
        <CookieConsent />
      </>
    );
  }

  if (route === '/reset-password') {
    return (
      <>
        <ResetPasswordScreen />
        <CookieConsent />
      </>
    );
  }

  if (route === '/verify-email') {
    return (
      <>
        <VerifyEmailScreen />
        <CookieConsent />
      </>
    );
  }

  // The main shell renders only once auth is unequivocally resolved. While
  // the first session resolution is in flight, `session === null` would
  // otherwise be misread as "guest" and flash the operational UI (and its
  // guest chrome) before the authenticated state lands.
  if (!authResolved && (route === '/app' || route === '/app/schedule')) {
    return (
      <>
        <div className="container" role="status" style={{ padding: '48px 16px', color: 'var(--text-muted)' }}>
          {t('common.loading')}
        </div>
        <CookieConsent />
      </>
    );
  }

  // EMPLOYEE without linked employee record: safe blocked state, no data.
  const unlinkedEmployee = session?.role === 'EMPLOYEE' && !session.employeeId;
  const activeMembership = session?.memberships.find((m) => m.organizationId === session.organizationId);
  // A valid organization does not require a linked Employee, an ADMIN, an
  // Area, an import, or a schedule. Employee linkage is an explicit optional
  // capability, so OWNER-only organizations must reach the dashboard.
  const accountIncomplete = unlinkedEmployee;
  const plannerAreaId = session?.role === 'PLANNER'
    ? (activeMembership?.scopedAreaId ?? null)
    : effectiveAreaId;
  const plannerNeedsArea = session?.role === 'PLANNER'
    && !activeMembership?.scopedAreaId
    && activeAreas.length > 0;
  const activeOrganizationName = session?.memberships.find((membership) => membership.organizationId === session.organizationId)?.organizationName ?? '';
  const viewedEmployee = session?.role === 'EMPLOYEE'
    ? selfEmployee
    : employees.find((employee) => employee.id === selectedEmployeeId) ?? null;
  const riuArea = isRiuOrganization(activeOrganizationName)
    ? activeAreas.find((area) => area.code?.trim().toUpperCase() === 'RIU')
    : undefined;
  const isRiuImageTarget = (employee: typeof viewedEmployee) => Boolean(riuArea && employee?.status === 'active'
    && employee.areaId === riuArea.id);
  // RIU image import targets the employee selected in the dashboard; with no
  // selection (team view) it falls back to the session's own linked employee.
  const riuImageEmployee = isRiuImageTarget(viewedEmployee) ? viewedEmployee
    : !viewedEmployee && isRiuImageTarget(linkedSelfEmployee) ? linkedSelfEmployee : null;
  const viewedEmployeeArea = viewedEmployee?.areaId
    ? activeAreas.find((area) => area.id === viewedEmployee.areaId) ?? null
    : null;
  const effectiveAreaContext = activeAreas.length === 0
    ? null
    : noAreaFilterActive
    ? { name: t('areas.noAreasOption') }
    : (effectiveAreaId
      ? activeAreas.find((area) => area.id === effectiveAreaId) ?? null
      : (viewedEmployeeArea ?? orderedActiveAreas[0] ?? null));
  const calendarEmployeeControl = session && !needsOrgChoice && !accountIncomplete ? (
    session.role === 'EMPLOYEE' ? (
      <div className="calendar-toolbar__employee-readonly" data-testid="calendar-employee-readonly">
        <span className="calendar-toolbar__employee-label">{t('team.employeeLabel')}</span>
        <strong>{selfEmployee?.name ?? t('shell.noEmployee')}</strong>
      </div>
    ) : activeVisibleEmployees.length > 0 ? (
      <div className="calendar-toolbar__employee-filter" data-testid="calendar-employee-filter">
        <SearchableSelect
          label={t('team.employeeLabel')}
          value={selectedEmployeeId ?? ''}
          placeholder={t('employeeSelect.placeholder')}
          onChange={(employeeId) => void handleSelectEmployee(employeeId)}
          searchPlaceholder={t('employeeSelect.searchPlaceholder')}
          emptyMessage={t('employeeSelect.noResults')}
          ariaLabel={t('team.employeeLabel')}
          options={activeVisibleEmployees.map((employee) => ({
            value: employee.id,
            label: formatEmployeeProfileLabel(employee.name, employee.externalEmployeeId),
            searchText: `${employee.name} ${employee.externalEmployeeId ?? ''}`.toLowerCase(),
          }))}
          style={{ width: '100%', minWidth: 0 }}
        />
      </div>
    ) : (
      <div className="calendar-toolbar__employee-placeholder" data-testid="calendar-employee-placeholder">
        <span className="calendar-toolbar__employee-label">{t('team.employeeLabel')}</span>
        <strong>{t('employeeSelect.placeholder')}</strong>
      </div>
    )
  ) : null;
  const canSelectCalendarArea = session?.role === 'OWNER' || session?.role === 'ADMIN';
  // Primary area first (orderedActiveAreas), then "(Sin áreas)".
  const adminAreaFilterOptions = [
    ...orderedActiveAreas.map((area) => ({
      value: area.id,
      label: area.name,
      searchText: `${area.name} ${area.code ?? ''}`.toLowerCase(),
    })),
    { value: NO_AREA_FILTER, label: t('areas.noAreasOption'), searchText: t('areas.noAreasOption').toLowerCase() },
  ];
  const showEmployeeAreaSelector = session?.role === 'EMPLOYEE' && selfEmployeeAreas.length >= 2;
  const calendarAreaControl = session && !needsOrgChoice && !accountIncomplete && (
    showEmployeeAreaSelector ? (
      <div className="calendar-toolbar__area-filter" data-testid="calendar-area-filter">
        <SearchableSelect
          label={t('areas.contextLabel')}
          value={effectiveAreaId ?? ''}
          onChange={(value) => { if (value) setSelectedAreaId(value); }}
          searchable={selfEmployeeAreas.length >= AREA_SEARCH_MIN_OPTIONS}
          searchPlaceholder={t('areas.searchPlaceholder')}
          emptyMessage={t('orgSelector.noResults')}
          ariaLabel={t('areas.contextLabel')}
          options={selfEmployeeAreas.map((area) => ({
            value: area.id,
            label: area.name,
            searchText: `${area.name} ${area.code ?? ''}`.toLowerCase(),
          }))}
          style={{ width: '100%' }}
        />
      </div>
    ) : orderedActiveAreas.length >= 2 && canSelectCalendarArea ? (
      <div className="calendar-toolbar__area-filter" data-testid="calendar-area-filter">
        <SearchableSelect
          label={t('areas.contextLabel')}
          value={noAreaFilterActive ? NO_AREA_FILTER : (effectiveAreaId ?? '')}
          onChange={(value) => { if (value) setSelectedAreaId(value); }}
          searchable={adminAreaFilterOptions.length >= AREA_SEARCH_MIN_OPTIONS}
          searchPlaceholder={t('areas.searchPlaceholder')}
          emptyMessage={t('orgSelector.noResults')}
          ariaLabel={t('areas.contextLabel')}
          options={adminAreaFilterOptions}
          style={{ width: '100%' }}
        />
      </div>
    ) : null
  );
  const contextSummary = session && !needsOrgChoice && !accountIncomplete ? (
    <>
      <span className="app-shell__context-summary-item" title={activeOrganizationName}>
        <small>{t('shell.organization')}</small><strong>{activeOrganizationName}</strong>
      </span>
      <span className="app-shell__context-summary-item app-shell__context-summary-item--role">
        <small>{t('shell.role')}</small><strong>{session.role ? t(`role.${session.role.toLowerCase()}`) : ''}</strong>
      </span>
      <span className="app-shell__context-summary-item app-shell__context-summary-item--employee" title={viewedEmployee?.name ?? t('shell.noEmployee')}>
        <small>{t('shell.employee')}</small><strong>{viewedEmployee?.name ?? t('shell.noEmployee')}</strong>
      </span>
      {effectiveAreaContext && (
        <span className="app-shell__context-summary-item app-shell__context-summary-item--area" data-testid="app-shell-context-area" title={effectiveAreaContext.name}>
          <small>{t('areas.contextLabel')}</small><strong>{effectiveAreaContext.name}</strong>
        </span>
      )}
    </>
  ) : null;
  const plannerInitialDate = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('date') ?? undefined
    : undefined;

  const contextContent = session && !needsOrgChoice && !accountIncomplete ? (
    <div className="team-bar" data-testid="app-shell-context">
      <label>
        {t('orgSelector.activeLabel')}
        {session.memberships.length > 1 ? (
          <SearchableSelect
            label=""
            value={session.organizationId ?? ''}
            onChange={(organizationId) => void handleSwitchOrganization(organizationId)}
            searchPlaceholder={t('orgSelector.searchPlaceholder')}
            emptyMessage={t('orgSelector.noResults')}
            ariaLabel={t('orgSelector.title')}
            options={session.memberships.map((membership) => ({
              value: membership.organizationId,
              label: membership.organizationName,
              searchText: membership.organizationName.toLowerCase(),
            }))}
            style={{ width: '100%', fontWeight: 700 }}
          />
        ) : (
          <strong>{session.memberships.find((membership) => membership.organizationId === session.organizationId)?.organizationName ?? ''}</strong>
        )}
      </label>
      <label>
        {t('team.roleLabel')}
        <strong>{session.role ? t(`role.${session.role.toLowerCase()}`) : ''}</strong>
      </label>
      {session.role !== 'EMPLOYEE' && activeAreas.length === 1 && (
        <label>
          {t('areas.contextLabel')}
          <strong>{activeAreas[0].name}</strong>
        </label>
      )}
      {session.role !== 'EMPLOYEE' && orderedActiveAreas.length >= 2 && (
        <label>
          {t('areas.contextLabel')}
          <SearchableSelect
            label=""
            value={noAreaFilterActive ? NO_AREA_FILTER : (effectiveAreaId ?? '')}
            onChange={(value) => { if (value) setSelectedAreaId(value); }}
            searchable={adminAreaFilterOptions.length >= AREA_SEARCH_MIN_OPTIONS}
            searchPlaceholder={t('areas.searchPlaceholder')}
            emptyMessage={t('orgSelector.noResults')}
            ariaLabel={t('areas.contextLabel')}
            options={adminAreaFilterOptions}
            style={{ width: '100%' }}
          />
        </label>
      )}
      {session.role !== 'EMPLOYEE' && (
        <label>
          {t('team.employeeLabel')}
          <SearchableSelect
            label=""
            value={selectedEmployeeId ?? ''}
            onChange={(employeeId) => void handleSelectEmployee(employeeId)}
            searchPlaceholder={t('employeeSelect.searchPlaceholder')}
            emptyMessage={visibleEmployees.length === 0 ? t('employeeSelect.noEmployees') : t('employeeSelect.noResults')}
            ariaLabel={t('team.employeeLabel')}
            options={visibleEmployees
              .filter((employee) => employee.status === 'active')
              .map((employee) => ({
                value: employee.id,
                label: formatEmployeeProfileLabel(employee.name, employee.externalEmployeeId),
                searchText: `${employee.name} ${employee.externalEmployeeId ?? ''}`.toLowerCase(),
              }))}
            style={{ width: '100%' }}
          />
        </label>
      )}
    </div>
  ) : null;

  if (route === '/app/schedule' && authResolved && session && session.role !== 'EMPLOYEE' && !needsOrgChoice && !accountIncomplete && plannerNeedsArea) {
    return (
      <>
        <AppShell
          role={session.role}
          userName={session.user.displayName}
          userRole={session.role ? t(`role.${session.role.toLowerCase()}`) : ''}
          activeSection="planner"
          themeControl={<ThemeToggle />}
          languageControl={<LanguageToggle />}
          contextContent={contextContent}
      contextSummary={contextSummary}
          onImport={() => { if (!isImporting) setIsImportOpen(true); }}
          onAddShift={() => { if (!isImporting) { setEditingShiftId(null); setDraftShiftDate(null); setIsModalOpen(true); } }}
          onHistory={() => { if (!isImporting) setIsImportHistoryOpen(true); }}
          onPlanner={() => navigate('/app/schedule')}
          onApprovals={(session?.role === 'PLANNER' || isAdminRole(session.role)) ? () => openRequestCenter('pending') : undefined}
          pendingRequestsCount={pendingApprovalsCount}
          onTeam={isAdminRole(session.role) ? () => setIsEquipoOpen(true) : undefined}
          onFormatProfiles={() => setIsFormatProfilesOpen(true)}
          onSettings={isAdminRole(session.role) ? () => setIsSettingsOpen(true) : undefined}
          onLogout={() => void handleLogout()}
        >
          <div className="planner-scope-unavailable" data-testid="planner-scope-unavailable" role="alert">
            <section className="card">
            <h1>{t('planner.scopeUnavailableTitle')}</h1>
            <p style={{ color: 'var(--text-muted)' }}>{t('planner.scopeUnavailableDescription')}</p>
            </section>
          </div>
        </AppShell>
        <CookieConsent />
      </>
    );
  }

  if (route === '/app/schedule' && authResolved && session && session.role !== 'EMPLOYEE' && !needsOrgChoice && !accountIncomplete) {
    return (
      <>
        <AppShell
          role={session.role}
          userName={session.user.displayName}
          userRole={session.role ? t(`role.${session.role.toLowerCase()}`) : ''}
          activeSection="planner"
          themeControl={<ThemeToggle />}
          languageControl={<LanguageToggle />}
          contextContent={contextContent}
          contextSummary={contextSummary}
          onImport={() => { if (!isImporting) setIsImportOpen(true); }}
          onAddShift={() => { if (!isImporting) { setEditingShiftId(null); setDraftShiftDate(null); setIsModalOpen(true); } }}
          onHistory={() => { if (!isImporting) setIsImportHistoryOpen(true); }}
          onPlanner={() => navigate('/app/schedule')}
          onApprovals={(session?.role === 'PLANNER' || isAdminRole(session.role)) ? () => openRequestCenter('pending') : undefined}
          pendingRequestsCount={pendingApprovalsCount}
          onTeam={isAdminRole(session.role) ? () => setIsEquipoOpen(true) : undefined}
          onFormatProfiles={() => setIsFormatProfilesOpen(true)}
          onSettings={isAdminRole(session.role) ? () => setIsSettingsOpen(true) : undefined}
          onLogout={() => void handleLogout()}
        >
          <ModalShell
            isOpen
            onClose={() => { navigate('/app'); void refreshCalendarData(); }}
            title={t('planner.title')}
            closeAriaLabel={t('planner.close')}
            workspace
            fullscreen
            hideHeader
            maxWidth="1440px"
          >
            <WeeklyPlanner
              areaId={plannerAreaId}
              canEdit={session.role === 'OWNER' || session.role === 'ADMIN' || session.role === 'PLANNER'}
              embedded
              initialDate={plannerInitialDate}
              modalHeader
              onClose={() => { navigate('/app'); void refreshCalendarData(); }}
            />
          </ModalShell>
        </AppShell>
        <CookieConsent />
      </>
    );
  }

  return (
    <>
    <AppShell
      role={session?.role ?? null}
      userName={session?.user.displayName ?? ''}
      userRole={session?.role ? t(`role.${session.role.toLowerCase()}`) : undefined}
      activeSection="calendar"
      themeControl={<ThemeToggle />}
      languageControl={<LanguageToggle />}
          contextSummary={contextSummary}
      onSignIn={!session ? () => { if (!isImporting) setIsAuthOpen(true); } : undefined}
      onImport={session && effectiveAreaId && activeVisibleEmployees.length === 0 ? undefined : () => { if (!isImporting && authResolved) setIsImportOpen(true); }}
      onAddShift={session && (!activeEmployeeId || noAreaCreateBlocked) ? undefined : () => {
        if (isImporting) return;
        setEditingShiftId(null);
        setDraftShiftDate(null);
        setIsModalOpen(true);
      }}
      onSelfImport={session?.role === 'EMPLOYEE' && session.employeeId ? () => {
        if (!isImporting) setIsImportOpen(true);
      } : undefined}
      onHistoricalAdd={session?.role === 'EMPLOYEE' && session.employeeId ? () => {
        if (isImporting) return;
        setEditingShiftId(null);
        setDraftShiftDate(getPreviousOperationalDate());
        setIsModalOpen(true);
      } : undefined}
      onRequests={session?.role === 'EMPLOYEE' && session.employeeId ? () => {
        if (!isImporting) setIsEmployeeRequestsOpen(true);
      } : undefined}
      onMyRequests={session && session.role !== 'EMPLOYEE' && session.employeeId ? () => openRequestCenter('mine') : undefined}
      onHistory={session ? () => { if (!isImporting) setIsImportHistoryOpen(true); } : undefined}
      onPlanner={session && session.role !== 'EMPLOYEE' ? () => navigate('/app/schedule') : undefined}
      onApprovals={session && (session.role === 'PLANNER' || isAdminRole(session.role)) ? () => openRequestCenter('pending') : undefined}
      pendingRequestsCount={pendingApprovalsCount}
      onTeam={session && isAdminRole(session.role) ? () => { if (!isImporting) setIsEquipoOpen(true); } : undefined}
      onFormatProfiles={session ? () => { if (!isImporting) setIsFormatProfilesOpen(true); } : undefined}
      onSettings={session && isAdminRole(session.role) ? () => { if (!isImporting) setIsSettingsOpen(true); } : undefined}
      onLogout={session ? () => { if (!isImporting) void handleLogout(); } : undefined}
    >
      <div className={`dashboard-body${isImporting || isSavingShift ? ' app--busy' : ''}`} aria-busy={isImporting || isSavingShift}>
        <CalendarToolbar
          onOpenStats={!accountIncomplete && !needsOrgChoice ? () => setStatsOpen(true) : undefined}
          reconciliationCount={session && activeEmployeeId ? pendingReconciliationCount : 0}
          onOpenReconciliation={session && activeEmployeeId ? () => setReconciliationOpen(true) : undefined}
          year={currentYear}
          month={currentMonth}
          shiftCount={currentMonthShifts.length}
          areaControl={calendarAreaControl}
          employeeControl={calendarEmployeeControl}
          onNavigate={(delta) => { if (!isImporting) handleNavigate(delta); }}
          onRefresh={() => { if (!isImporting) void refreshCalendarData(); }}
          isRefreshing={isRefreshingCalendar}
        />
        {appFeedback && !(isModalOpen && appFeedback.kind === 'alert') && (
          <div
            role={appFeedback.kind === 'alert' ? 'alert' : 'status'}
            aria-live={appFeedback.kind === 'alert' ? 'assertive' : 'polite'}
            style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', marginBottom: '12px', padding: '10px 12px', borderRadius: '10px', border: `1px solid ${appFeedback.kind === 'alert' ? 'var(--danger-border)' : 'var(--glass-border)'}`, background: appFeedback.kind === 'alert' ? 'var(--danger-bg)' : 'var(--panel-muted-bg)' }}
          >
            <span>{appFeedback.message}</span>
            <button type="button" className="btn-outline" onClick={() => setAppFeedback(null)} aria-label={t('common.close')} style={{ padding: '3px 8px', minHeight: 'auto', flexShrink: 0 }}>
              {t('common.close')}
            </button>
          </div>
        )}
        {!session && <div className="dashboard-sign-in-hint"><button type="button" className="btn-outline" onClick={() => { if (!isImporting) setIsAuthOpen(true); }}>{t('auth.signIn')}</button></div>}

        {accountIncomplete && (
          <div
            role="status"
            style={{
              padding: '20px',
              border: '1px solid var(--glass-border)',
              borderRadius: '12px',
              background: 'var(--panel-muted-bg)',
              textAlign: 'center',
              marginBottom: '12px',
            }}
          >
            <strong>{t('unlinkedEmployee.title')}</strong>
            <p style={{ margin: '8px 0 12px', color: 'var(--text-muted)' }}>
              {t('unlinkedEmployee.description')}
            </p>
            <button
              type="button"
              className="btn-outline"
              onClick={() => { if (!isImporting) void handleLogout(); }}
              style={{ padding: '8px 14px', fontWeight: 700 }}
            >
              {t('auth.logoutAction')}
            </button>
          </div>
        )}

        {!accountIncomplete && !needsOrgChoice && (
          <>
        {session && calendarBootstrapLoading ? (
          <div className="calendar-stage" role="status" data-testid="calendar-bootstrap-loading">
            {t('common.loading')}
          </div>
        ) : (
        <>
        <section className="calendar-stage">
          <MonthGrid
            year={currentYear}
            month={currentMonth}
            shifts={calendarShifts}
            onEditShift={handleEditShift}
            onDeleteShift={handleDeleteShift}
            onCreateShift={handleCreateShiftForDate}
            role={session?.role ?? null}
            editableScheduleDates={editableScheduleDates}
            employeeId={activeEmployeeId}
            provenanceEnabled={Boolean(session && activeEmployeeId)}
            canReconcile={Boolean(canConfigureTarget)}
            requestedDetailDate={requestedDetailDate}
            requestedDetailNonce={requestedDetailNonce}
            annotations={annotations}
            canEditAnnotations={Boolean(session?.role && ['OWNER', 'ADMIN', 'PLANNER'].includes(session.role))}
            onAnnotationsChanged={() => setAnnotationsVersion((value) => value + 1)}
            onDayChanged={() => { void refreshCalendarData(); }}
            pendingTimeOff={pendingTimeOff}
            markGuardDays={isRiuOrganization(activeOrganizationName)}
            createDisabled={Boolean(session && (!activeEmployeeId || noAreaCreateBlocked))}
          />
        </section>
        <StatisticsModal
          isOpen={statsOpen}
          onClose={() => setStatsOpen(false)}
          employeeId={session ? activeEmployeeId : null}
          areaId={session ? shiftsAreaParam : null}
          year={currentYear}
          month={currentMonth}
          monthLabel={monthLabel}
          today={todayOperational}
          target={currentYearTarget
            ? {
              minimumAnnualMinutes: currentYearTarget.minimumAnnualMinutes,
              maximumAnnualMinutes: currentYearTarget.maximumAnnualMinutes,
              includedShiftTypes: currentYearTarget.includedShiftTypes,
            }
            : null}
          showContract={Boolean(session && activeEmployeeId)}
          canConfigureTarget={Boolean(canConfigureTarget)}
          refreshKey={calendarDataVersion + (currentYearTarget?.updatedAt ? currentYearTarget.updatedAt.length : 0)}
          localMonthShifts={currentMonthShifts}
          localYearShifts={currentYearShifts}
          onConfigureTarget={() => { setStatsOpen(false); setTargetModalOpen(true); }}
        />
        <ReconciliationModal
          isOpen={reconciliationOpen}
          onClose={() => setReconciliationOpen(false)}
          worklist={reconciliation}
          loading={reconciliationLoading}
          failed={reconciliationFailed}
          onRetry={() => setReconciliationAttempt((value) => value + 1)}
          canKeepCurrent={Boolean(canConfigureTarget)}
          onResolved={() => { setReconciliationAttempt((value) => value + 1); void refreshCalendarData(); }}
          onReview={(date) => {
            setReconciliationOpen(false);
            setCurrentYear(Number(date.slice(0, 4)));
            setCurrentMonth(Number(date.slice(5, 7)) - 1);
            openDayDetail(date);
          }}
          onViewDay={(date) => {
            setReconciliationOpen(false);
            setCurrentYear(Number(date.slice(0, 4)));
            setCurrentMonth(Number(date.slice(5, 7)) - 1);
          }}
        />
        {session && activeEmployeeId && (
          <AnnualTargetModal
            isOpen={targetModalOpen}
            onClose={() => setTargetModalOpen(false)}
            employeeId={activeEmployeeId}
            employeeName={activeEmployeeName}
            year={currentYear}
            current={currentYearTarget}
            canEdit={Boolean(canConfigureTarget)}
            onSaved={(saved) => {
              if (saved.targetKind === 'CONTRACTUAL' && saved.periodType === 'ANNUAL') {
                setAnnualTargets((targets) => [...targets.filter((target) => target.year !== saved.year), saved]);
              }
              setCalendarDataVersion((value) => value + 1);
            }}
          />
        )}
        </>
        )}
          </>
        )}
      </div>
    </AppShell>

      {appToast && (
        <div className="ac-toast-stack" aria-live="polite" aria-atomic="false" data-testid="app-toast-stack">
          <section className="ac-toast" data-tone={appToast.tone} role="status" data-testid="app-toast">
            <div className="ac-toast__header">
              <p className="ac-toast__title">{t(appToast.tone === 'success' ? 'common.success' : 'common.notice')}</p>
              <button type="button" className="ac-toast__dismiss btn-outline" onClick={() => setAppToast(null)} aria-label={t('common.close')}>
                {t('common.close')}
              </button>
            </div>
            <p className="ac-toast__summary">{appToast.message}</p>
          </section>
        </div>
      )}

      {(isImporting || isSavingShift) && (
        <div className="app-operation-lock" role="presentation" aria-busy="true">
          <div className="app-operation-lock__status" role="status" aria-live="polite" tabIndex={-1} data-import-progress>
            <span className="app-operation-lock__spinner" aria-hidden="true" />
            {isImporting ? t('importModal.importing') : t('shiftModal.working')}
          </div>
        </div>
      )}

      <ShiftModal
        isOpen={isModalOpen && !isImporting}
        editingShift={editingShift}
        defaultDate={draftShiftDate}
        maxDate={isAdminRole(session?.role) ? null : getPreviousOperationalDate()}
        isSaving={isSavingShift}
        sessionRole={session?.role}
        currentEmployeeId={session?.employeeId}
        feedback={isModalOpen && appFeedback?.kind === 'alert' ? appFeedback.message : null}
        onAcknowledged={(shiftId, acknowledgedAt) => {
          setShifts((prev) =>
            prev.map((s) =>
              s.id === shiftId
                ? { ...s, acknowledgementStatus: 'ACKNOWLEDGED', acknowledgedAt }
                : s
            )
          );
        }}
        onClose={() => {
          if (isImporting || isSavingShift) {
            return;
          }
          setIsModalOpen(false);
          setDraftShiftDate(null);
          setAppFeedback((current) => (current?.kind === 'alert' ? null : current));
        }}
        onSave={handleSaveShift}
        onDelete={handleDeleteShift}
      />

      {contextualShift && (
        <ShiftContextDialog
          isOpen
          date={new Intl.DateTimeFormat(locale === 'es' ? 'es-ES' : 'en-GB', { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(`${contextualShift.shift.date}T00:00:00Z`))}
          employeeName={employees.find((employee) => employee.id === contextualShift.employeeId)?.name ?? ''}
          incoming={{ shiftType: getShiftType(contextualShift.shift), startTime: contextualShift.shift.startTime || null, endTime: contextualShift.shift.endTime || null }}
          plan={contextualShift.plan}
          error={contextualError}
          onCancel={() => { setContextualShift(null); setContextualError(null); }}
          onConfirm={handleContextualConfirm}
        />
      )}

      <ConfirmDialog
        isOpen={pendingWholeDayOverride !== null}
        title={t('conflicts.wholeDayOverrideTitle')}
        description={pendingWholeDayOverride
          ? t('conflicts.wholeDayOverrideDescription', {
            fullDayType: pendingWholeDayOverride.fullDayType,
            shiftType: getShiftType(pendingWholeDayOverride.shift),
            date: pendingWholeDayOverride.shift.date,
          })
          : ''}
        confirmLabel={t('conflicts.wholeDayOverrideConfirm')}
        cancelLabel={t('common.cancel')}
        onCancel={() => setPendingWholeDayOverride(null)}
        onConfirm={async () => {
          const pending = pendingWholeDayOverride;
          setPendingWholeDayOverride(null);
          if (pending) await handleSaveShift(pending.shift, true);
        }}
      />

      <RequestCenterModal
        isOpen={isApprovalsOpen && !isImporting}
        onClose={() => {
          setIsApprovalsOpen(false);
          setEmployeeRequestView('list');
          // Only a decision or an own request changed server state: closing a
          // read-only visit no longer reloads the whole calendar.
          if (requestCenterChangedRef.current) {
            requestCenterChangedRef.current = false;
            void refreshCalendarData();
          }
        }}
        onChanged={() => { requestCenterChangedRef.current = true; }}
        initialTab={requestCenterTab}
        canManage={Boolean(session && (session.role === 'PLANNER' || isAdminRole(session.role)))}
        hasEmployee={Boolean(session?.employeeId)}
        currentEmployeeId={session?.employeeId}
        currentUserId={session?.user?.id}
        areas={activeAreas.map((area) => ({ id: area.id, name: area.name }))}
        pendingCount={pendingApprovalsCount}
        onPendingCountChange={setPendingApprovalsCount}
        mine={session?.employeeId ? (
          <RequestStatus
            employeeId={session.employeeId}
            view={employeeRequestView}
            onViewChange={setEmployeeRequestView}
            onSelectShift={handleOpenAssociatedShift}
            refreshSignal={employeeRequestRefreshSignal}
            onRefresh={() => {
              requestCenterChangedRef.current = true;
              setEmployeeRequestRefreshSignal((current) => current + 1);
            }}
          />
        ) : null}
      />

      {session?.role === 'EMPLOYEE' && session.employeeId && (
        <ModalShell
          isOpen={isEmployeeRequestsOpen && !isImporting}
          onClose={() => {
            setIsEmployeeRequestsOpen(false);
            setEmployeeRequestView('list');
          }}
          title={
            employeeRequestView === 'create'
              ? t('employeePortal.newRequest')
              : employeeRequestView === 'detail'
                ? t('employeeChangeRequest.title')
                : session.role === 'EMPLOYEE'
                  ? t('employeePortal.requests')
                  : t('employeePortal.myRequests')
          }
          closeAriaLabel={t('common.close')}
          maxWidth={employeeRequestView === 'create' ? '860px' : '780px'}
          height={employeeRequestView === 'create' ? 'auto' : 'min(calc(100dvh - 32px), 960px)'}
          workspace
        >
          <RequestStatus
            employeeId={session.employeeId}
            view={employeeRequestView}
            onViewChange={setEmployeeRequestView}
            onSelectShift={handleOpenAssociatedShift}
            refreshSignal={employeeRequestRefreshSignal}
            onRefresh={() => setEmployeeRequestRefreshSignal((current) => current + 1)}
          />
        </ModalShell>
      )}

      {session?.employeeId && isNewEmployeeRequestOpen && (
        <NewChangeRequestModal
          isOpen={isNewEmployeeRequestOpen && !isImporting}
          employeeId={session.employeeId}
          onClose={() => setIsNewEmployeeRequestOpen(false)}
          onCreated={() => {
            setIsNewEmployeeRequestOpen(false);
            setEmployeeRequestRefreshSignal((current) => current + 1);
          }}
        />
      )}

      <SettingsModal
        isOpen={isSettingsOpen && !isImporting}
        onClose={() => setIsSettingsOpen(false)}
        onRestartOnboarding={() => {
          resetOnboarding();
          setIsSettingsOpen(false);
          setIsOnboardingOpen(true);
        }}
        session={session ? { 
          user: { id: session.user.id, email: session.user.email, displayName: session.user.displayName }, 
          role: session.role, 
          employeeId: session.employeeId, 
          organizationId: session.organizationId, 
          memberships: session.memberships 
        } : null}
        employees={employees}
        selectedEmployeeId={selectedEmployeeId}
        onEmployeeNameChange={() => {
          if (session) {
            void hydrateAuthenticated(session);
          }
        }}
        onOpenTeam={() => {
          setIsSettingsOpen(false);
          setIsEquipoOpen(true);
        }}
        onAccountNameChange={() => {
          // The session object is held in App state and hydrateAuthenticated
          // does not refresh it — re-fetch so the MonthHeader displayName
          // fallback (and any other session-driven UI) updates immediately.
          void (async () => {
            const fresh = await fetchSession();
            if (fresh) {
              setSession(fresh);
            }
          })();
        }}
        onOrganizationReset={() => {
          setIsSettingsOpen(false);
          setSelectedEmployeeId(null);
          if (session) {
            void hydrateAuthenticated(session);
          }
        }}
        onOrganizationNameChange={() => {
          // Same reasoning as onAccountNameChange: the renamed org's name
          // lives in session.memberships, which hydrateAuthenticated does
          // not refresh — re-fetch the session so it's reflected immediately.
          void (async () => {
            const fresh = await fetchSession();
            if (fresh) {
              setSession(fresh);
            }
          })();
        }}
      />

      <OnboardingModal
        isOpen={isOnboardingOpen && !isImporting}
        onClose={() => setIsOnboardingOpen(false)}
        onFileChosen={(chosen) => {
          setIsOnboardingOpen(false);
          setOnboardingFile(chosen);
          setIsImportOpen(true);
        }}
        userId={session?.user.id ?? null}
      />

      {(!session || session.role === 'EMPLOYEE' || Boolean(adminIndividualImport)) && (
        <ImportModal
          isOpen={isImportOpen}
          onClose={() => {
            if (isImporting) {
              return;
            }
            setIsImportOpen(false);
            setOnboardingFile(null);
            setAdminIndividualImport(null);
          }}
          onConfirmImport={handleConfirmImport}
          isImporting={isImporting}
          onImportStateChange={(importing) => setAppOperation(importing ? 'importing' : 'idle')}
          initialContext={{ month: currentMonth, year: currentYear }}
          existingShifts={shifts}
          initialFile={adminIndividualImport?.file ?? onboardingFile}
          employeePreset={(() => {
            if (adminIndividualImport) {
              return {
                name: adminIndividualImport.employee.name,
                externalId: adminIndividualImport.employee.externalEmployeeId,
              };
            }
            // EMPLOYEE identity is never the team-bar selector (admin-only
            // concept) — always the user's own linked employee record.
            if (!session) {
              return null;
            }
            if (session.role !== 'EMPLOYEE') return null; // the dashboard selection is never the import target
            const self = employees.find((employee) => employee.id === session.employeeId);
            return self ? { name: self.name, externalId: self.externalEmployeeId ?? '' } : null;
          })()}
          employeeTargetFixed={session?.role !== 'EMPLOYEE' && Boolean(adminIndividualImport?.employeeId)}
          loadEmployeeShifts={loadRemoteShifts}
          identityLocked={session?.role === 'EMPLOYEE'}
          canAssociateIdentity={session?.role === 'ADMIN' || session?.role === 'OWNER'}
          lockedEmployeeId={session?.employeeId ?? null}
          userId={session?.user.id ?? null}
          organizationId={session?.organizationId ?? null}
          riuImageAreaId={session?.role === 'EMPLOYEE'
            ? (riuImageEmployee ? riuArea?.id : undefined)
            // Any individual import whose target is an active RIU employee accepts RIU roster images, also when the
            // modal was opened from a spreadsheet and the image is uploaded afterwards.
            : adminIndividualImport?.riuImageAreaId ?? (isRiuImageTarget(
              employees.find((employee) => employee.id === adminIndividualImport?.employeeId) ?? null,
            ) ? riuArea?.id : undefined)}
          isAuthenticated={Boolean(session)}
          areas={activeAreas}
          currentAreaId={effectiveAreaId}
          allowAreaChoice={isAdminRole(session?.role)}
        />
      )}

      {session && canImportPlanning && !adminIndividualImport && (
        <TeamImportModal
          isOpen={isImportOpen}
          onClose={() => { if (!isImporting) setIsImportOpen(false); }}
          isImporting={isImporting}
          onImportStateChange={(importing) => setAppOperation(importing ? 'importing' : 'idle')}
          onImported={() => {
            void hydrateAuthenticated(session);
            void refreshCalendarData();
          }}
          sessionRole={session.role}
          currentPlan={session.plan ?? null}
          onSwitchOrg={(organizationId) => void handleSwitchOrganization(organizationId)}
          areas={activeAreas}
          currentAreaId={effectiveAreaId}
          allowAreaChoice={isAdminRole(session.role)}
          riuImageEmployeeName={riuImageEmployee?.name}
          onRiuImage={riuImageEmployee ? (file) => setAdminIndividualImport({
            file,
            employee: {
              key: riuImageEmployee.id,
              name: riuImageEmployee.name,
              externalEmployeeId: riuImageEmployee.externalEmployeeId ?? '',
              shifts: [],
            },
            employeeId: riuImageEmployee.id,
            riuImageAreaId: riuArea?.id,
          }) : undefined}
          onSingleEmployeeDetected={async (file, employee) => {
            // The DOCUMENT defines who is imported; the employee selected in the dashboard only filters what is being viewed.
            // TRYP individual exports carry the source system's payroll code (an ALIAS, never the canonical id): the server
            // resolves it (alias -> canonical id -> unique exact name) and the identity panel confirms it explicitly.
            const trypExport = await import('./ingestion/adapters/tryp-calendar-export')
              .then(({ parseTrypCalendarExport }) => parseTrypCalendarExport(file))
              .catch(() => null);
            if (trypExport?.sourceIdentifier) {
              const verdict = await resolveSourceIdentity({
                sourceSystem: trypExport.sourceSystem,
                externalIdentifier: trypExport.sourceIdentifier,
                documentName: trypExport.employeeName ?? employee.name,
              }).catch(() => null);
              // The server resolved the document to a canonical employee (known alias, canonical id or a unique exact name):
              // the import works with THAT employee (name + canonical id from the directory), never with the alias or the
              // name printed in the document. Prefer the loaded directory row; the verdict itself is authoritative otherwise.
              const resolvedEmployee = verdict && (verdict.status === 'MAPPED' || verdict.status === 'CANONICAL' || verdict.status === 'CANDIDATE')
                ? verdict.employee
                : null;
              const documentEmployee = resolvedEmployee
                ? employees.find((candidate) => candidate.id === resolvedEmployee.id)
                  ?? { id: resolvedEmployee.id, name: resolvedEmployee.name, externalEmployeeId: resolvedEmployee.externalEmployeeId } as Pick<RemoteEmployee, 'id' | 'name' | 'externalEmployeeId'>
                : null;
              if (session?.role === 'PLANNER' && !documentEmployee) {
                // Not resolvable inside the planner's scope: stop before anything can be written or offered.
                setAppFeedback({ kind: 'alert', message: t('importModal.plannerEmployeeUnavailable') });
                setIsImportOpen(false);
                return;
              }
              setAdminIndividualImport({
                file,
                employee: {
                  ...employee,
                  name: documentEmployee?.name ?? employee.name,
                  // Canonical id from the database; the document's payroll code is never shown as the employee id.
                  externalEmployeeId: documentEmployee ? (documentEmployee.externalEmployeeId ?? '') : '',
                },
                employeeId: documentEmployee?.id ?? null,
              });
              return;
            }
            const matching = employees.filter((candidate) => (
              employee.externalEmployeeId
                ? candidate.externalEmployeeId === employee.externalEmployeeId
                : normalizeText(candidate.name) === normalizeText(employee.name)
            ));
            const resolved = matching.length === 1 ? matching[0] : null;
            if (session?.role === 'PLANNER' && !resolved) {
              setAppFeedback({ kind: 'alert', message: t('importModal.plannerEmployeeUnavailable') });
              setIsImportOpen(false);
              return;
            }
            if (resolved) {
              setSelectedEmployeeId(resolved.id);
            }
            setAdminIndividualImport({
              file,
              employee: {
                ...employee,
                // The application directory is authoritative. Never copy an
                // identifier from an informational worksheet into this path.
                externalEmployeeId: resolved?.externalEmployeeId ?? employee.externalEmployeeId,
              },
              employeeId: resolved?.id ?? null,
            });
          }}
        />
      )}

      {importResult ? (
        <ImportResultModal
          isOpen
          onClose={() => {
            setImportResult(null);
            setPendingImportRetry(null);
            setEquipoRecoveryResult(null);
          }}
          report={importResult}
          onOpenPlanner={session && session.role !== 'EMPLOYEE' ? () => { setImportResult(null); navigate('/app/schedule'); } : undefined}
          onResolveDifferences={session && activeEmployeeId ? () => { setImportResult(null); setReconciliationOpen(true); } : undefined}
          onCompleteEmployee={(employeeId) => {
            if (importResult && 'status' in importResult && importResult.status !== 'PASS' && importResult.status !== 'FAIL') {
              setEquipoRecoveryResult(importResult as ImportOutcomeReport);
            }
            setImportResult(null);
            setEquipoInitialEmployeeId(employeeId);
            setIsEquipoOpen(true);
          }}
          onRetry={pendingImportRetry ? () => {
            const retry = pendingImportRetry;
            setImportResult(null);
            setPendingImportRetry(null);
            void handleConfirmImport(
              retry.newShifts,
              retry.targetPeriod,
              retry.selector,
              retry.areaId,
              retry.fileName,
              retry.fileFingerprint,
            );
          } : undefined}
        />
      ) : null}

      {importResolutionState ? (
        <ModalShell
          isOpen
          onClose={() => {
            importResolutionState.resolve(false);
            setImportResolutionState(null);
          }}
          title={importResolutionState.title}
          closeAriaLabel={t('importResult.close')}
          footer={(
            <>
              <button
                className="btn-outline"
                type="button"
                onClick={() => {
                  importResolutionState.resolve(false);
                  setImportResolutionState(null);
                }}
              >
                {importResolutionState.cancelLabel}
              </button>
              <button
                className="btn-gold"
                type="button"
                onClick={() => {
                  importResolutionState.resolve(true);
                  setImportResolutionState(null);
                }}
              >
                {importResolutionState.confirmLabel}
              </button>
            </>
          )}
        >
          <p style={{ color: 'var(--text-muted)', lineHeight: 1.5, marginTop: 0 }}>
            {importResolutionState.description}
          </p>
        </ModalShell>
      ) : null}

      <OrgSelectorModal
        isOpen={Boolean(session) && needsOrgChoice && (session?.memberships.length ?? 0) > 0}
        memberships={session?.memberships ?? []}
        onSelect={(organizationId) => void handleSwitchOrganization(organizationId)}
        onLogout={() => void handleLogout()}
      />

      <OnboardingChoiceModal
        isOpen={Boolean(session) && needsOrgChoice && (session?.memberships.length ?? 0) === 0}
        onConfirm={handleOnboarding}
        ownerDisplayName={session?.user.displayName ?? ''}
        ownerEmail={session?.user.email ?? ''}
        onLogout={() => void handleLogout()}
      />

      <FormatProfileMigrationModal
        isOpen={formatProfileMigrationOpen}
        localProfiles={loadFormatProfiles()}
        remoteStore={getFormatProfileStore(session?.organizationId ?? null)}
        onDone={() => {
          window.localStorage.setItem(FORMAT_PROFILE_MIGRATION_DONE_KEY, 'done');
          setFormatProfileMigrationOpen(false);
        }}
        onKeepLocal={() => {
          window.localStorage.setItem(FORMAT_PROFILE_MIGRATION_DONE_KEY, 'local-only');
          setFormatProfileMigrationOpen(false);
        }}
        onCancel={() => setFormatProfileMigrationOpen(false)}
      />

      {isEquipoOpen && session && (
        <EquipoModal
          isOpen={isEquipoOpen && !isImporting}
          onClose={() => {
            setIsEquipoOpen(false);
            setEquipoInitialEmployeeId(null);
            if (equipoRecoveryResult) {
              setImportResult(equipoRecoveryResult);
              setEquipoRecoveryResult(null);
            }
          }}
          employees={employees}
          areas={areas}
          currentUserId={session.user.id}
          currentUserRole={session.role}
          initialEmployeeId={equipoInitialEmployeeId}
          onChanged={() => {
            // Team changes only alter the roster and areas: refresh those two in
            // parallel instead of re-running the whole hydration (which also
            // re-fetched the calendar month and flashed its loading state).
            if (!session) return;
            void Promise.all([listRemoteAreas(), listRemoteEmployees()])
              .then(([nextAreas, nextEmployees]) => {
                setAreas(nextAreas);
                setEmployees(nextEmployees);
              })
              .catch(() => { void hydrateAuthenticated(session); });
          }}
        />
      )}

      <ImportHistoryModal
        isOpen={isImportHistoryOpen && !isImporting}
        onClose={() => setIsImportHistoryOpen(false)}
        session={session}
        onReverted={() => {
          // A reversion can remove, restore or re-state rows (and annotations / plan) of ANY employee: re-read the currently viewed
          // employee's calendar from the server, the single source of truth for what the reversion actually did.
          if (session && selectedEmployeeId) {
            void refreshCalendarData(selectedEmployeeId);
            setAnnotationsVersion((value) => value + 1);
          }
        }}
      />

      <FormatProfilesModal
        isOpen={isFormatProfilesOpen && !isImporting}
        onClose={() => setIsFormatProfilesOpen(false)}
        store={getFormatProfileStore(session?.organizationId ?? null)}
        canManage={isAdminRole(session?.role)}
      />

      {importConflictState && (
        <div className="modal-overlay" data-import-conflict>
          <div className="modal-content" role="dialog" aria-modal="true" aria-label={t('importConflict.title')} style={{ maxWidth: '520px' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: '1.15rem', fontWeight: 800 }}>{t('importConflict.title')}</h3>
            <p style={{ margin: '0 0 10px', color: 'var(--text-muted)', lineHeight: 1.5 }}>
              {t('importConflict.description')}
            </p>
            <div style={{ display: 'grid', gap: '10px', marginBottom: '16px' }}>
              <div style={{ border: '1px solid var(--glass-border)', borderRadius: '12px', padding: '12px', background: 'var(--panel-muted-bg)' }}>
                <div style={{ fontSize: '0.76rem', color: 'var(--text-subtle)', marginBottom: '4px' }}>{t('importConflict.existing')}</div>
                <div style={{ fontWeight: 700 }}>{describeShift(importConflictState.existing, locale, t)}</div>
              </div>
              <div style={{ border: '1px solid var(--glass-border)', borderRadius: '12px', padding: '12px', background: 'var(--panel-muted-bg)' }}>
                <div style={{ fontSize: '0.76rem', color: 'var(--text-subtle)', marginBottom: '4px' }}>{t('importConflict.incoming')}</div>
                <div style={{ fontWeight: 700 }}>{describeShift(importConflictState.incoming, locale, t)}</div>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', flexWrap: 'wrap' }}>
              <button
                className="btn-outline"
                onClick={() => {
                  importConflictState.resolve('skip');
                  setImportConflictState(null);
                }}
                style={{ padding: '10px 14px', fontWeight: 700 }}
              >
                {t('importConflict.skip')}
              </button>
              <button
                className="btn-outline"
                onClick={() => {
                  importConflictState.resolve('abort');
                  setImportConflictState(null);
                }}
                style={{ padding: '10px 14px', fontWeight: 700, borderColor: 'var(--danger)', color: 'var(--danger)' }}
              >
                {t('importConflict.abort')}
              </button>
              <button
                className="btn-gold"
                onClick={() => {
                  importConflictState.resolve('replace');
                  setImportConflictState(null);
                }}
                style={{ padding: '10px 14px', fontWeight: 800 }}
              >
                {t('importConflict.replace')}
              </button>
            </div>
          </div>
        </div>
      )}
      <LegalFooter />
      <CookieConsent />
    </>
  );
}

export default App;
