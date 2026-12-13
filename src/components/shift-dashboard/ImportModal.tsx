import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, FileText, Loader2, Trash2, Upload, X } from 'lucide-react';
import { CalendarImportContext, ImportPeriod, ParsedCalendarShift } from '../../lib/import-types';
import { classifyDocument } from '../../ingestion/document-kind';
import {
  getImportFormatLabel,
  importAcceptAttribute,
  importFormatsDisplayLine,
} from '../../ingestion/formats';
import { analyzeItemsForImport, ItemAnalysis } from '../../ingestion/analysis';
import {
  buildImportDiagnosis,
  diagnosisFromError,
  ImportDiagnosis,
} from '../../ingestion/diagnostics';
import { EmployeeSelector } from '../../ingestion/core/row-detection';
import { detectTeamRoster } from '../../ingestion/team-roster';
import { PdfTextItem } from '../../ingestion/core/text-items';
import { loadUserProfile, saveUserProfile } from '../../lib/profile';
import { createDriftCandidate, getFormatProfileStore, toProfileHintList } from '../../lib/format-profile-store';
import { ImportResult, ImportWarningCode } from '../../lib/import-quality';
import { trackTtfvEvent } from '../../lib/ttfv';
import { Shift } from '../../lib/types';
import { normalizeShiftTypeLabel } from '../../lib/shifts';
import { getShiftTypes, getShiftTypeSemantics, shiftTypeCountsAsWork } from '../../lib/shift-types';
import { translateShiftTypeLabel } from '../../lib/i18n';
import type { ShiftCodeMapping } from '../../ingestion/core/shift-code-profile';
import { useI18n } from '../../lib/use-i18n';
import { useEscapeClose } from '../../lib/use-escape-close';
import { classifyImportChanges, semanticShiftFingerprint } from '../../lib/import-dedup';
import { AssistantCompletion, ProfileAssistantPanel } from './ProfileAssistantPanel';
import { AssistantAnswers, buildProfileFromTokenMeanings, buildCodeOverridesFromAnswers } from '../../ingestion/assistant';
import { STATE_CHIP_STYLES, STATE_I18N_KEYS } from './import-state-copy';
import { previewPlanImport, RemoteArea } from '../../lib/remote';
import type { PlanImportPreview } from '../../lib/remote';
import { fingerprintFile } from '../../lib/file-fingerprint';
import { decisionIncludesFuture, deriveEffectiveTemporalSummary, splitImportByOperationalDate } from '../../lib/import-temporal';
import type { FutureImportDecision } from '../../lib/import-temporal';
import { FutureImportConsent } from './FutureImportConsent';
import { SourceIdentityPanel, type ResolvedSourceEmployee } from './SourceIdentityPanel';
import type { DocumentAnalysisResult, ImportSourceInfo } from '../../ingestion/parsers/file';

export interface SelfImportSummary {
  totalRows: number;
  ownRows: number;
  ignoredRows: number;
  unidentifiedRows: number;
  futureOwnRows: number;
  identityAmbiguous?: boolean;
}

interface ImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirmImport: (
    shifts: Shift[],
    targetPeriod: ImportPeriod,
    selector?: { name: string; externalId: string; employeeId?: string },
    /** Area the import belongs to (null = org-scoped). Guests never send one. */
    areaId?: string | null,
    fileName?: string,
    fileFingerprint?: string,
    selfImportSummary?: SelfImportSummary,
    futureImportDecision?: FutureImportDecision,
    importSource?: ImportSourceInfo,
  ) => Promise<boolean>;
  initialContext: CalendarImportContext;
  /** Current calendar shifts, used to preview the new/unchanged/changed/removed diff before confirming. */
  existingShifts?: Shift[];
  /** Loads the calendar of the employee the DOCUMENT resolves to (the dashboard selection is not the import scope). */
  loadEmployeeShifts?: (employeeId: string) => Promise<Shift[]>;
  /** File pre-selected by the onboarding wizard; analysis starts automatically on open. */
  initialFile?: File | null;
  /** Authenticated mode: employee selected in the team bar. Prefills the
   * identity fields so the parser targets that person's row. */
  employeePreset?: { name: string; externalId: string } | null;
  /** EMPLOYEE role: identity comes from the
   * account, not free text — Name/ID become read-only context, never a
   * selector the user can retype to import as someone else. */
  identityLocked?: boolean;
  /** ADMIN/OWNER: may explicitly associate a source-system number with an employee. */
  canAssociateIdentity?: boolean;
  /** Name/ID show the EMPLOYEE SELECTED in ShiftImport (canonical id from the database): informative, not editable. */
  employeeTargetFixed?: boolean;
  /** Employee linked to the account (EMPLOYEE role): the only acceptable target. */
  lockedEmployeeId?: string | null;
  /** Current authenticated user ID for user-scoped profile loading. */
  userId?: string | null;
  /** Active organization (null = guest): selects local vs organization-scoped
   * format-profile persistence. See src/lib/format-profile-store.ts. */
  organizationId?: string | null;
  riuImageAreaId?: string;
  /** Active areas of the org (empty for guests / area-less orgs → no area UI). */
  areas?: RemoteArea[];
  /** Area context inherited from the dashboard (null = whole company). */
  currentAreaId?: string | null;
  /** ADMIN may re-target the import to another area before confirming;
   * EMPLOYEE/guest never get a selector (their context is read-only). */
  allowAreaChoice?: boolean;
  isImporting?: boolean;
  onImportStateChange?: (importing: boolean) => void;
  /** Preview is available to guests, but persistence is authenticated-only. */
  isAuthenticated?: boolean;
}

/** ImportWarning.code (SCREAMING) → quality.warnings.* i18n key (camelCase). */
const WARNING_I18N_KEYS: Record<ImportWarningCode, string> = {
  UNKNOWN_SHIFT_TOKEN: 'quality.warnings.unknownShiftToken',
  EMPLOYEE_MATCH_WEAK: 'quality.warnings.employeeMatchWeak',
  MULTIPLE_EMPLOYEE_MATCHES: 'quality.warnings.multipleEmployeeMatches',
  DATE_MAPPING_UNCERTAIN: 'quality.warnings.dateMappingUncertain',
  PROFILE_DRIFT: 'quality.warnings.profileDrift',
  PARTIAL_EXTRACTION: 'quality.warnings.partialExtraction',
  UNKNOWN_CELL: 'quality.warnings.unknownCell',
  UNSUPPORTED_SECTION: 'quality.warnings.unsupportedSection',
};

const MAX_VISIBLE_WARNINGS = 4;
const XLSX_STYLE_TOKEN_PREFIX = '__xlsx_style__:';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type ColorResolution =
  | { kind: 'shift-type'; typeId: string }
  | { kind: 'ignored' };

interface ModalSelectOption {
  value: string;
  label: string;
}

function isNonWorkingShift(shift: Pick<ParsedCalendarShift, 'shiftType'>): boolean {
  const typeId = normalizeShiftTypeLabel(shift.shiftType ?? '');
  return Boolean(typeId) && !shiftTypeCountsAsWork(typeId);
}

const isMissingTime = (value: string): boolean => value.trim() === '' || value === '??:??';

/**
 * A row is importable when it carries complete data: full-day rows (typed,
 * no times — Libre/Vacaciones/…) import as-is; timed rows (including
 * temporal Ausencia) need BOTH times
 * resolved. A `??:??` start/end is never imported as a complete shift —
 * the row stays out of the ready set until the user edits or deletes it.
 */
function hasImportableShiftData(shift: ParsedCalendarShift): boolean {
  const startMissing = isMissingTime(shift.startTime);
  const endMissing = isMissingTime(shift.endTime);
  const typeId = normalizeShiftTypeLabel(shift.shiftType ?? '');
  if (typeId && getShiftTypeSemantics(typeId).timed) {
    return !startMissing && !endMissing;
  }
  if (typeId && !shiftTypeCountsAsWork(typeId)) {
    return startMissing === endMissing;
  }
  return !startMissing && !endMissing;
}

/** Maps a reviewed parsed row to the domain Shift the app persists. */
function toDomainShift(shift: ParsedCalendarShift): Shift {
  const normalizedType = normalizeShiftTypeLabel(shift.shiftType ?? '');
  // Whole-day types (Día libre, Vacaciones, Baja) never carry hours.
  const allDay = getShiftTypeSemantics(normalizedType || 'Regular').allDay;
  return {
    id: crypto.randomUUID(),
    date: shift.date,
    startTime: allDay || shift.startTime === '??:??' ? '' : shift.startTime,
    endTime: allDay || shift.endTime === '??:??' ? '' : shift.endTime,
    shiftType: normalizedType || 'Regular',
    countsAsWork: shiftTypeCountsAsWork(normalizedType || 'Regular'),
    location: normalizedType || 'Regular',
    origin: 'IMP',
    sourceFormat: shift.sourceFormat ?? undefined,
    annotations: shift.annotations,
  };
}

function ModalSelect({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  value: string;
  options: ModalSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuPosition, setMenuPosition] = useState<React.CSSProperties>({});

  // The menu renders in a body portal anchored to the trigger: the modal's
  // own clipping chain (`.import-modal-grid`/`.import-modal-left` use
  // overflow:hidden) would otherwise cut the dropdown or grow a scroll region.
  // Anchored to the
  // trigger rect, capped at 240px or the viewport space actually available —
  // short lists show fully, long lists scroll inside the menu. Flips upward
  // when there is no usable room below.
  const MENU_MAX_HEIGHT = 240;
  const VIEWPORT_GAP = 12;
  const MIN_USEFUL_SPACE = 140;

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_GAP;
    const spaceAbove = rect.top - VIEWPORT_GAP;
    const openUp = spaceBelow < MIN_USEFUL_SPACE && spaceAbove > spaceBelow;
    const available = Math.max(96, Math.min(MENU_MAX_HEIGHT, openUp ? spaceAbove : spaceBelow));
    setMenuPosition(openUp
      ? { position: 'fixed', left: rect.left, width: rect.width, bottom: window.innerHeight - rect.top + 6, maxHeight: available }
      : { position: 'fixed', left: rect.left, width: rect.width, top: rect.bottom + 6, maxHeight: available });
  }, []);

  useEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    // Capture scroll from any ancestor (the modal card itself scrolls on
    // small viewports) so the anchored menu never detaches from its trigger.
    window.addEventListener('scroll', updateMenuPosition, true);
    window.addEventListener('resize', updateMenuPosition);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('scroll', updateMenuPosition, true);
      window.removeEventListener('resize', updateMenuPosition);
    };
  }, [open, updateMenuPosition]);

  const selectedOption = options.find((option) => option.value === value);

  return (
    <div ref={rootRef} style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.8rem', color: 'var(--text-muted)', position: 'relative', minWidth: 0 }}>
      <span>{label}</span>
      <button
        ref={triggerRef}
        type="button"
        className="modal-select-trigger"
        onClick={() => !disabled && setOpen((current) => !current)}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        aria-disabled={disabled}
        style={{
          width: '100%',
          minHeight: '44px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          padding: '10px 12px',
          border: '1px solid var(--glass-border)',
          borderRadius: '8px',
          background: 'var(--glass-bg)',
          color: 'var(--text-primary)',
          boxSizing: 'border-box',
        }}
      >
        <span>{selectedOption?.label ?? ''}</span>
        <ChevronDown size={16} />
      </button>
      {open && !disabled && createPortal(
        <div
          ref={menuRef}
          className="modal-select-menu"
          role="listbox"
          style={{
            ...menuPosition,
            zIndex: 1100,
            overflowY: 'auto',
            padding: '6px',
            border: '1px solid var(--glass-border)',
            borderRadius: '12px',
            background: 'var(--panel-muted-bg)',
            boxShadow: '0 18px 38px rgba(3, 8, 24, 0.42)',
            boxSizing: 'border-box',
          }}
        >
          {options.map((option) => {
            const isSelected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                className={isSelected ? 'modal-select-option is-selected' : 'modal-select-option'}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                role="option"
                aria-selected={isSelected}
                style={{
                  width: '100%',
                  display: 'block',
                  textAlign: 'left',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: isSelected ? 'rgba(96, 165, 250, 0.28)' : 'transparent',
                  color: 'var(--text-primary)',
                  boxSizing: 'border-box',
                }}
              >
                {option.label}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}

export const ImportModal = ({ isOpen, onClose, onConfirmImport, initialContext, existingShifts: dashboardShifts = [], loadEmployeeShifts, initialFile = null, employeePreset = null, identityLocked = false, canAssociateIdentity = false, employeeTargetFixed = false, lockedEmployeeId = null, userId = null, organizationId = null, riuImageAreaId, areas = [], currentAreaId = null, allowAreaChoice = false, isImporting = false, onImportStateChange, isAuthenticated = true }: ImportModalProps) => {
  const { locale, t, tl } = useI18n();
  const formatProfileStore = useMemo(() => getFormatProfileStore(organizationId), [organizationId]);
  const monthOptions = tl('calendar.months');
  const now = new Date();
  const [file, setFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const interactionLocked = confirming || isImporting;
  const [errorDiagnosis, setErrorDiagnosis] = useState<ImportDiagnosis | null>(null);
  const [authError, setAuthError] = useState(false);
  const [periodConflictResolved, setPeriodConflictResolved] = useState(false);
  const [parsedShifts, setParsedShifts] = useState<ParsedCalendarShift[]>([]);
  // Predictable focus destination after deleting a preview row (UXR-F1-M01 /
  // CX-F03 AC-2): the row's own trash button loses its DOM node on removal,
  // so focus would otherwise fall back to <body>. This tracks the removed
  // row's index so the effect below can redirect focus once the shorter
  // array has re-rendered.
  const [pendingRemovalFocusIndex, setPendingRemovalFocusIndex] = useState<number | null>(null);
  const rowRemoveButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const emptyPreviewRef = useRef<HTMLDivElement | null>(null);
  const [scanTime, setScanTime] = useState<string | null>(null);
  const [employeeName, setEmployeeName] = useState(() => userId ? loadUserProfile(userId).displayName : '');
  const [employeeId, setEmployeeId] = useState(() => userId ? loadUserProfile(userId).employeeIdentifiers[0] ?? '' : '');
  const [selectedMonth, setSelectedMonth] = useState(String(initialContext.month));
  const [selectedYear, setSelectedYear] = useState(String(initialContext.year));
  const [selectedPeriod, setSelectedPeriod] = useState(String(initialContext.month));
  const [riuSourceName, setRiuSourceName] = useState('');
  const [riuImageError, setRiuImageError] = useState(false);
  const [riuExcelError, setRiuExcelError] = useState(false);
  const isRiuImage = Boolean(riuImageAreaId && file && classifyDocument(file) === 'image');
  // The RIU roster prints the employee name as stored in the app: prefill it, the user can still edit it.
  const riuPrefilledFileRef = useRef<File | null>(null);
  useEffect(() => {
    if (!isRiuImage || !file || riuPrefilledFileRef.current === file) return;
    riuPrefilledFileRef.current = file;
    if (employeePreset?.name) setRiuSourceName((current) => current || employeePreset.name);
  }, [isRiuImage, file, employeePreset?.name]);

  // Area the import will be registered under: inherited from the dashboard
  // context, re-targetable only when allowAreaChoice (ADMIN, 2+ areas).
  const [importAreaId, setImportAreaId] = useState<string | null>(currentAreaId);
  const [canStartFreshImport, setCanStartFreshImport] = useState(false);
  const [detectedFormat, setDetectedFormat] = useState<string | null>(null);
  // Phase 1A: analysis-driven quality state + inline assistant session.
  const [analysis, setAnalysis] = useState<DocumentAnalysisResult | null>(null);
  const [sourceEmployee, setSourceEmployee] = useState<ResolvedSourceEmployee | null>(null);
  const [qualityOverride, setQualityOverride] = useState<ImportResult | null>(null);
  const [assistantSession, setAssistantSession] = useState<{ items: PdfTextItem[]; itemAnalysis: ItemAnalysis } | null>(null);
  const [assistantDismissed, setAssistantDismissed] = useState(false);
  // Format Memory persistence never blocks the import (section 15/16): a
  // failed save/list/use-recording surfaces here instead of failing
  // silently. Reset on every new analysis so a stale warning from a
  // previous file never lingers.
  const [formatMemoryWarning, setFormatMemoryWarning] = useState<'SAVE_FAILED' | 'STORE_UNAVAILABLE' | null>(null);
  // Server-side VLM fallback stage: 'analyzing' while the document is being
  // re-analyzed visually; the abort controller cancels the fetch on
  // reset/close (see resetImportState and the unmount effect).
  const [vlmStage, setVlmStage] = useState<'analyzing' | null>(null);
  const vlmAbortRef = useRef<AbortController | null>(null);
  // identityLocked (EMPLOYEE) + a multi-person roster: true when the roster
  // was successfully detected but no row matched the account's own employee.
  const [selfNotFound, setSelfNotFound] = useState(false);
  const [selfAmbiguous, setSelfAmbiguous] = useState(false);
  const [selfImportSummary, setSelfImportSummary] = useState<SelfImportSummary | null>(null);
  const [futureImportDecision, setFutureImportDecision] = useState<FutureImportDecision>('historical-only');
  const [planPreview, setPlanPreview] = useState<PlanImportPreview | null>(null);
  const [planPreviewLoading, setPlanPreviewLoading] = useState(false);
  // Auto-publication is offered (and pre-selected, F1 defaults) only when the server simulated it for this actor and file.
  const decisionTouchedRef = useRef(false);
  const chooseDecision = (decision: FutureImportDecision) => { decisionTouchedRef.current = true; setFutureImportDecision(decision); };
  useEffect(() => {
    const eligible = Boolean(planPreview && typeof planPreview.autoPublish === 'object' && planPreview.autoPublish.eligible);
    if (eligible && !decisionTouchedRef.current && futureImportDecision === 'historical-only') setFutureImportDecision('historical-and-auto-publish');
    if (!eligible && !planPreviewLoading && futureImportDecision === 'historical-and-auto-publish') setFutureImportDecision('historical-and-plan');
  }, [planPreview, planPreviewLoading, futureImportDecision]);
  // CX-F01: on narrow viewports the file/identity block ate all the fixed
  // modal height, leaving 0px for the shifts list (audit: five rows in the
  // DOM, list measuring 0px). Collapsed by default so review has room;
  // never unmounted, so expanding/collapsing or rotating never loses edits
  // (AC-3) — the underlying fields keep this same component's state. Only
  // relevant post-parse: pre-parse, the block is always the full height it
  // needs to be, there is nothing to collapse.
  const [identitySummaryExpanded, setIdentitySummaryExpanded] = useState(false);
  const [colorResolutions, setColorResolutions] = useState<Record<string, ColorResolution>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);
  const initialFileHandledRef = useRef<File | null>(null);

  const activeShiftTypes = useMemo(() => getShiftTypes(), []);
  const unknownColorTokens = useMemo(() => {
    if (analysis?.kind !== 'excel') return [];
    const tokens = analysis.questions.flatMap((q) =>
      q.kind === 'token-meaning' && q.token.startsWith(XLSX_STYLE_TOKEN_PREFIX) ? [q.token] : [],
    );
    return [...new Set(tokens)];
  }, [analysis]);
  const hasUnknownColors = unknownColorTokens.length > 0;
  const hasUnresolvedColors = hasUnknownColors && unknownColorTokens.some((token) => !colorResolutions[token]);
  const previewTrackedRef = useRef(false);

  const availableYears = Array.from({ length: 7 }, (_, index) => String(now.getFullYear() - 2 + index));
  const monthSelectOptions = useMemo(
    () => monthOptions.map((label, index) => ({ value: String(index), label })),
    [monthOptions],
  );
  const yearSelectOptions = useMemo(
    () => availableYears.map((yearOption) => ({ value: yearOption, label: yearOption })),
    [availableYears],
  );
  const areaSelectOptions = useMemo(
    () => [
      { value: '', label: t('areas.allCompany') },
      ...areas.map((area) => ({ value: area.id, label: area.name })),
    ],
    [areas, t],
  );
  const currentAreaName = areas.find((area) => area.id === currentAreaId)?.name ?? null;

  // Existing shifts for the diff: those of the employee the document resolves to, never the employee selected in the dashboard.
  const documentHasSourceIdentity = Boolean(analysis?.source?.system && analysis.source.identifier && loadEmployeeShifts);
  const [scopedExisting, setScopedExisting] = useState<{ employeeId: string; status: 'ready' | 'error'; shifts: Shift[] } | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!sourceEmployee || !loadEmployeeShifts) { setScopedExisting(null); return undefined; }
    setScopedExisting(null);
    loadEmployeeShifts(sourceEmployee.id)
      .then((loaded) => { if (!cancelled) setScopedExisting({ employeeId: sourceEmployee.id, status: 'ready', shifts: loaded }); })
      .catch(() => { if (!cancelled) setScopedExisting({ employeeId: sourceEmployee.id, status: 'error', shifts: [] }); });
    return () => { cancelled = true; };
  }, [sourceEmployee, loadEmployeeShifts]);
  const scopedReady = Boolean(sourceEmployee && scopedExisting?.employeeId === sourceEmployee.id && scopedExisting.status === 'ready');
  const existingShifts = useMemo(
    () => (documentHasSourceIdentity ? (scopedReady ? (scopedExisting?.shifts ?? []) : []) : dashboardShifts),
    [documentHasSourceIdentity, scopedReady, scopedExisting, dashboardShifts],
  );
  // While the document employee's calendar is loading (or failed to load) nothing can be confirmed against the wrong data.
  const scopeNotReady = documentHasSourceIdentity && Boolean(sourceEmployee) && !scopedReady;
  const sourceIdentityBlocking = Boolean(analysis?.source?.system && analysis.source.identifier && !sourceEmployee);
  const diffReady = !sourceIdentityBlocking && !scopeNotReady;
  const diffStatus = sourceIdentityBlocking
    ? 'PENDING_IDENTITY'
    : scopeNotReady
      ? scopedExisting?.status === 'error' ? 'TARGET_CALENDAR_ERROR' : 'LOADING_TARGET_CALENDAR'
      : 'READY';

  const temporalSummary = useMemo(() => {
    const ready = parsedShifts.filter(hasImportableShiftData);
    const split = splitImportByOperationalDate(ready);
    return {
      historical: split.historical.length,
      future: split.future.length,
      historicalRows: split.historical,
      futureRows: split.future,
    };
  }, [parsedShifts]);

  // Read-only simulation of what confirming would do for the employee the document resolves to (planning roles only, never self-import).
  useEffect(() => {
    let cancelled = false;
    if (identityLocked || !file || !sourceEmployee || temporalSummary.future === 0) { setPlanPreview(null); return undefined; }
    const rows = [...temporalSummary.historicalRows, ...temporalSummary.futureRows].map((row) => ({ ...toDomainShift(row), employeeId: sourceEmployee.id, areaId: importAreaId ?? null }));
    setPlanPreviewLoading(true);
    void (async () => {
      try {
        const result = await previewPlanImport({
          fileFingerprint: await fingerprintFile(file), employeeId: sourceEmployee.id, shifts: rows, areaId: importAreaId ?? null, importMode: 'individual',
        });
        if (!cancelled) setPlanPreview(result);
      } catch {
        if (!cancelled) setPlanPreview(null); // no planning capability or preview unavailable: only the plan option is offered
      } finally {
        if (!cancelled) setPlanPreviewLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [identityLocked, file, sourceEmployee, temporalSummary, importAreaId]);

  const importDiff = useMemo(() => {
    if (!diffReady) return null;
    const accepted = decisionIncludesFuture(futureImportDecision) && !identityLocked
      ? [...temporalSummary.historicalRows, ...temporalSummary.futureRows]
      : temporalSummary.historicalRows;
    const seen = new Set<string>();
    const readyForDiff = accepted.map(toDomainShift).filter((shift) => {
      const key = semanticShiftFingerprint(shift);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return classifyImportChanges(existingShifts, readyForDiff);
  }, [diffReady, existingShifts, futureImportDecision, identityLocked, temporalSummary]);

  // The badge must announce the effective destination, not the raw detected
  // count: role and the historical-only/draft decision can exclude every
  // future row from ever becoming a draft (CX-F04 — the precommit must not
  // promise a destination the confirmation will not honor).
  const effectiveTemporalSummary = useMemo(() => {
    const ready = parsedShifts.filter(hasImportableShiftData);
    const split = splitImportByOperationalDate(ready);
    return deriveEffectiveTemporalSummary(split, { identityLocked, decision: futureImportDecision });
  }, [parsedShifts, identityLocked, futureImportDecision]);

  const sourceAnnotationCounts = useMemo(() => {
    let dcf = 0;
    let comments = 0;
    for (const shift of parsedShifts) {
      for (const annotation of shift.annotations ?? []) {
        if (annotation.kind === 'DCF') dcf += 1;
        else comments += 1;
      }
    }
    return { dcf, comments };
  }, [parsedShifts]);
  // A TRYP export carries a source-system number: the target employee must be resolved explicitly (never by name).
  const actionableCount = useMemo(() => {
    if (!diffReady || !importDiff) return 0;
    if (parsedShifts.length === 0) {
      return 0;
    }
    return importDiff.additions.length;
  }, [diffReady, importDiff, parsedShifts.length]);
  const confirmButtonKey = !diffReady
    ? diffStatus === 'PENDING_IDENTITY'
      ? 'importModal.confirmPendingIdentity'
      : diffStatus === 'TARGET_CALENDAR_ERROR'
        ? 'importModal.confirmPendingCalendarError'
        : 'importModal.confirmPendingCalendar'
    : importDiff && importDiff.changed.length > 0 && importDiff.new.length > 0
      ? 'importModal.confirmImportMixed'
      : importDiff && importDiff.changed.length > 0
        ? importDiff.changed.length === 1 ? 'importModal.confirmImportChange' : 'importModal.confirmImportChanges'
      : 'importModal.confirmImport';
  const confirmButtonValues = {
    changes: importDiff?.changed.length ?? 0,
    new: importDiff?.new.length ?? 0,
    ready: actionableCount,
    total: parsedShifts.length,
  };

  const selectedContext = useMemo<CalendarImportContext | undefined>(
    () => selectedPeriod === 'multi' ? undefined : {
      month: Number.parseInt(selectedPeriod, 10),
      year: Number.parseInt(selectedYear, 10),
    },
    [selectedPeriod, selectedYear],
  );

  // Canonical import diagnosis: the single source of truth for the state
  // chip, the explanatory messages and whether confirm stays disabled.
  const diagnosis = useMemo<ImportDiagnosis | null>(() => {
    if (errorDiagnosis) {
      return errorDiagnosis;
    }
    if (!analysis) {
      return null;
    }
    const effectiveQuality: ImportResult = {
      ...(qualityOverride ?? analysis.quality),
      warnings: (qualityOverride ?? analysis.quality).warnings.filter((w) => {
        if (w.code === 'UNKNOWN_SHIFT_TOKEN') {
          const token = String(w.context?.token ?? '');
          return !colorResolutions[token];
        }
        return true;
      }),
    };
    const unresolvedQuestions = analysis.questions.filter((question) => {
      if (question.kind === 'token-meaning' && question.token.startsWith(XLSX_STYLE_TOKEN_PREFIX)) {
        return !colorResolutions[question.token];
      }
      return true;
    });
    const effective: DocumentAnalysisResult = {
      ...analysis,
      // Live working set: row edits/deletions in the preview refresh the
      // diagnosis (e.g. INCOMPLETE_TIMES clears once the row is fixed).
      shifts: parsedShifts,
      quality: effectiveQuality,
      questions: assistantDismissed ? [] : unresolvedQuestions,
    };
    return buildImportDiagnosis(effective, {
      itemAnalysis: assistantSession?.itemAnalysis ?? null,
      selectedContext,
      periodConflictResolved,
      recoveryDismissed: assistantDismissed,
    });
  }, [errorDiagnosis, analysis, parsedShifts, qualityOverride, assistantDismissed, colorResolutions, assistantSession, periodConflictResolved, selectedContext]);

  const diagnosisBlocking = diagnosis?.diagnostics.some((diagnostic) => diagnostic.blocking) ?? false;
  const monthMismatch = diagnosis?.diagnostics.find(
    (diagnostic) => diagnostic.code === 'MONTH_MISMATCH' && diagnostic.blocking,
  ) ?? null;

  useEscapeClose(isOpen && !interactionLocked, onClose);

  // Abort any in-flight VLM analysis when the modal closes or unmounts (the
  // component stays mounted with isOpen=false, so close ≠ unmount here).
  useEffect(() => {
    if (!isOpen) {
      vlmAbortRef.current?.abort();
      vlmAbortRef.current = null;
    }
    return () => {
      vlmAbortRef.current?.abort();
      vlmAbortRef.current = null;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setCanStartFreshImport(parsedShifts.length > 0);
  }, [isOpen, parsedShifts.length]);

  // Sync the period selects from the visible calendar month only on open /
  // navigation — NOT after an analysis completes, so the detected document
  // period (set in runAnalysis) survives.
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setSelectedMonth(String(initialContext.month));
    setSelectedYear(String(initialContext.year));
    setSelectedPeriod(String(initialContext.month));
  }, [initialContext.month, initialContext.year, isOpen]);

  // The import area follows the dashboard context on open / area switch.
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setImportAreaId(currentAreaId);
  }, [currentAreaId, isOpen]);

  // Authenticated mode: prefill the parse identity from the selected employee.
  useEffect(() => {
    if (!isOpen || !employeePreset) {
      return;
    }
    setEmployeeName(employeePreset.name);
    setEmployeeId(employeePreset.externalId);
  }, [isOpen, employeePreset]);

  const buildSelector = useCallback((): EmployeeSelector => {
    const storedIdentifiers = userId ? loadUserProfile(userId).employeeIdentifiers : [];
    return {
      employeeName,
      employeeIdentifiers: [...new Set([employeeId.trim(), ...storedIdentifiers].filter(Boolean))],
    };
  }, [employeeName, employeeId, userId]);

  const runAnalysis = useCallback(async (target: File, contextOverride?: CalendarImportContext, xlsxStyleMappings?: Map<string, import('../../ingestion/core/shift-code-profile').ShiftCodeMapping>) => {
    setLoading(true);
    setRiuImageError(false);
    setErrorDiagnosis(null);
    setAuthError(false);
    setSelfNotFound(false);
    setSelfAmbiguous(false);
    decisionTouchedRef.current = false;
    setPlanPreview(null);
    setFutureImportDecision('historical-only');
    setColorResolutions({});
    setScanTime(null);
    setAnalysis(null);
    setSourceEmployee(null);
    setQualityOverride(null);
    setAssistantSession(null);
    setAssistantDismissed(false);
    setPeriodConflictResolved(false);
    setFormatMemoryWarning(null);
    setDetectedFormat(getImportFormatLabel(classifyDocument(target)));

    // identityLocked (EMPLOYEE): a document may legitimately be a whole-team
    // roster (many named employees). Never surface those other rows — try
    // roster detection first (same detector TeamImportModal uses) and, when
    // it finds more than one person, filter to the account's own employee
    // before anything reaches the preview UI. A non-roster document (the
    // common case: a personal-only file) falls through unchanged below.
    const riuImage = Boolean(riuImageAreaId && classifyDocument(target) === 'image');
    if (riuImage) setParsedShifts([]);
    if (identityLocked && !riuImage) {
      const isPdf = target.name.toLowerCase().endsWith('.pdf') || target.type.toLowerCase().includes('pdf');
      try {
        const rosterDetection = isPdf
          ? await import('../../ingestion/pdf-team-import').then(({ detectPdfTeamRoster }) => detectPdfTeamRoster(target))
          : detectTeamRoster(await target.text());
        const employees = rosterDetection?.employees ?? [];
        if (employees.length > 1) {
          const diagnostics = rosterDetection && 'diagnostics' in rosterDetection
            ? rosterDetection.diagnostics ?? []
            : [];
          const selfName = (employeePreset?.name ?? '').trim().toLowerCase();
          const selfExternalId = (employeePreset?.externalId ?? '').trim();
          const selfRows = employees.filter((employee) => (
            (selfExternalId && employee.externalEmployeeId === selfExternalId)
            || (selfName && employee.name.trim().toLowerCase() === selfName)
          ));
          const selfRow = selfRows.length === 1 ? selfRows[0] : null;
          const identifiableRows = employees.reduce((count, employee) => count + employee.shifts.length, 0);
          const unidentifiedRows = diagnostics.filter((diagnostic) => !diagnostic.employeeKey).length;
          setSelfImportSummary({
            totalRows: identifiableRows + diagnostics.length,
            ownRows: selfRow?.shifts.length ?? 0,
            ignoredRows: Math.max(0, identifiableRows - (selfRow?.shifts.length ?? 0)),
            unidentifiedRows,
            futureOwnRows: selfRow?.shifts.filter((shift) => shift.date > new Date().toISOString().slice(0, 10)).length ?? 0,
            identityAmbiguous: selfRows.length > 1,
          });
          setDetectedFormat(getImportFormatLabel(isPdf ? 'pdf' : 'csv'));
          if (selfRows.length > 1) {
            setSelfAmbiguous(true);
            setLoading(false);
            return;
          }
          if (!selfRow) {
            setSelfNotFound(true);
            setLoading(false);
            return;
          }
          setParsedShifts(selfRow.shifts);
          setLoading(false);
          return;
        }
      } catch (rosterError: unknown) {
        // Roster detection is a best-effort pre-check, not authoritative —
        // any failure here just falls through to the normal single-employee
        // pipeline below, which has its own error handling.
        console.warn('[ImportModal] Roster pre-check failed, falling back', rosterError);
      }
    }

    // The month/year selects are the authoritative user context: always
    // analyze under them. When the document's own evidence points elsewhere,
    // the diagnosis layer raises MONTH_MISMATCH instead of silently
    // re-dating — the user decides explicitly.
    const effectiveContext = contextOverride ?? {
      month: Number.parseInt(selectedPeriod === 'multi' ? String(initialContext.month) : selectedPeriod, 10),
      year: Number.parseInt(selectedYear, 10),
    };

    const startedAt = Date.now();
    vlmAbortRef.current?.abort();
    const vlmAbort = new AbortController();
    vlmAbortRef.current = vlmAbort;
    setVlmStage(null);
    try {
      let result: DocumentAnalysisResult;
      if (riuImage) {
        try {
          const { analyzeRiuImage } = await import('../../ingestion/adapters/riu-image');
          const { shifts, periods } = await analyzeRiuImage(target, riuSourceName, effectiveContext);
          result = {
            kind: 'image', context: effectiveContext, shifts, coveredPeriods: periods,
            quality: { state: 'REVIEW', confidence: 1, warnings: [], shifts },
            structure: null, questions: [],
          };
        } catch {
          if (!vlmAbort.signal.aborted) setRiuImageError(true);
          return;
        }
      } else {
        // Organization-scoped reuse: the hint list comes from the session
        // store (remote for authenticated sessions, local for guests) instead
        // of analysis.ts reading localStorage itself — a remote-fetch failure
        // degrades to "no hint" (still analyzes, just without silent reuse for
        // this one attempt) rather than blocking the import. The failure is
        // still observed (distinct from "the org legitimately has zero saved
        // formats") so it never disappears silently — section 16.
        let loadedProfiles: Awaited<ReturnType<typeof formatProfileStore.list>> = [];
        try {
          loadedProfiles = await formatProfileStore.list();
        } catch (listError) {
          console.error('[ImportModal] Format Memory: profile store unavailable', listError);
          setFormatMemoryWarning('STORE_UNAVAILABLE');
        }
        const profilesHint = toProfileHintList(loadedProfiles);
        const { analyzeDocumentFile } = await import('../../ingestion/parsers/file');
        result = await analyzeDocumentFile(target, buildSelector(), profilesHint, effectiveContext, {
          onStage: () => setVlmStage('analyzing'),
          signal: vlmAbort.signal,
        }, { styleMappings: xlsxStyleMappings });
      }
      if (vlmAbort.signal.aborted) {
        return; // reset/closed while analyzing: leave the cleared state alone
      }
      setAnalysis(result);
      setDetectedFormat(getImportFormatLabel(result.kind));
      setParsedShifts(result.shifts);
      const periods = result.coveredPeriods ?? [...new Map(
        result.shifts.filter((shift) => shift.date).map((shift) => [shift.date.slice(0, 7), {
          month: Number(shift.date.slice(5, 7)) - 1,
          year: Number(shift.date.slice(0, 4)),
        }]),
      ).values()];
      if (periods.length > 1) {
        setSelectedPeriod('multi');
        setSelectedYear(String(periods[0]?.year ?? selectedYear));
      } else if (periods[0]) {
        setSelectedPeriod(String(periods[0].month));
        setSelectedMonth(String(periods[0].month));
        setSelectedYear(String(periods[0].year));
      }
      setScanTime(((Date.now() - startedAt) / 1000).toFixed(1));
    } catch (importError: unknown) {
      if (vlmAbort.signal.aborted) {
        return;
      }
      console.error('[ImportModal] Error:', importError);
      // Structured diagnosis instead of a raw exception — no parser names,
      // no stack traces (XLSX crash, OCR failure, unsupported format, ...).
      setErrorDiagnosis(diagnosisFromError(importError));
    } finally {
      setLoading(false);
      setVlmStage(null);
    }
  }, [buildSelector, selectedPeriod, selectedYear, initialContext.month, identityLocked, employeePreset, formatProfileStore, riuImageAreaId, riuSourceName]);

  // Onboarding handoff: a pre-selected file auto-starts the pipeline once.
  useEffect(() => {
    if (!isOpen) {
      initialFileHandledRef.current = null;
      setRiuSourceName('');
      setRiuImageError(false);
      return;
    }
    if (!initialFile || initialFileHandledRef.current === initialFile) {
      return;
    }
    initialFileHandledRef.current = initialFile;
    setFile(initialFile);
    setParsedShifts([]);
    setErrorDiagnosis(null);
    setAuthError(false);
    setPeriodConflictResolved(false);
    setScanTime(null);
    if (!(riuImageAreaId && classifyDocument(initialFile) === 'image')) void runAnalysis(initialFile);
  }, [isOpen, initialFile, runAnalysis, riuImageAreaId]);

  // The assistant needs the positioned items + item-level analysis, which
  // DocumentAnalysisResult intentionally does not carry; derive them lazily
  // only when there are questions worth asking. Tabular (CSV) results carry
  // a parsed table instead of a positional structure — the panel works off
  // it directly.
  useEffect(() => {
    if (!isOpen || !analysis || !file || assistantDismissed) {
      return;
    }
    if (analysis.questions.length === 0 || (analysis.structure === null && !analysis.table)) {
      return;
    }
    let cancelled = false;
    void import('../../ingestion/parsers/file').then(({ extractDocumentItems }) => extractDocumentItems(file)).then((items) => {
      if (cancelled) {
        return;
      }
      setAssistantSession({
        items,
        itemAnalysis: analyzeItemsForImport(items, analysis.context, buildSelector()),
      });
    }).catch((extractError: unknown) => {
      console.error('[ImportModal] Assistant item extraction failed:', extractError);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, analysis, file, assistantDismissed, buildSelector]);

  // TTFV funnel: first preview with shifts of this import session.
  useEffect(() => {
    if (!previewTrackedRef.current && parsedShifts.length > 0) {
      previewTrackedRef.current = true;
      trackTtfvEvent('preview_ready');
    }
  }, [parsedShifts.length]);

  const resetImportState = () => {
    vlmAbortRef.current?.abort();
    vlmAbortRef.current = null;
    setVlmStage(null);
    setFile(null);
    setParsedShifts([]);
    setErrorDiagnosis(null);
    setSelfNotFound(false);
    setSelfAmbiguous(false);
    setSelfImportSummary(null);
    setPeriodConflictResolved(false);
    setScanTime(null);
    setDetectedFormat(null);
    setAnalysis(null);
    setColorResolutions({});
    setQualityOverride(null);
    setAssistantSession(null);
    setAssistantDismissed(false);
    setCanStartFreshImport(false);
    previewTrackedRef.current = false;
    initialFileHandledRef.current = null;
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0];
    if (!selected) {
      return;
    }

    setFile(selected);
    setParsedShifts([]);
    setErrorDiagnosis(null);
    setAuthError(false);
    setSelfNotFound(false);
    setSelfImportSummary(null);
    setPeriodConflictResolved(false);
    setScanTime(null);
    setAnalysis(null);
    setQualityOverride(null);
    setAssistantSession(null);
    setAssistantDismissed(false);
    previewTrackedRef.current = false;
  };

  const handleStartImport = async () => {
    if (!file) {
      return;
    }
    previewTrackedRef.current = false;
    // The user has had the month/year selects visible (and editable) since
    // the modal opened — a manually started scan honors that explicit
    // selection instead of always trusting auto-detection, which matters
    // for multi-month documents (TYPE_MULTI) where the same file legitimately
    // covers several months and auto-detect can only ever resolve to one.
    await runAnalysis(file, {
      month: Number.parseInt(selectedPeriod === 'multi' ? String(initialContext.month) : selectedPeriod, 10),
      year: Number.parseInt(selectedYear, 10),
    });
  };

  const handleUpdateShift = (index: number, field: keyof ParsedCalendarShift, value: string) => {
    const nextShifts = [...parsedShifts];
    nextShifts[index] = { ...nextShifts[index], [field]: value };
    setParsedShifts(nextShifts);
  };

  const handleRemoveShift = (index: number) => {
    setParsedShifts(parsedShifts.filter((_, currentIndex) => currentIndex !== index));
    setPendingRemovalFocusIndex(index);
  };

  useEffect(() => {
    if (pendingRemovalFocusIndex === null) return;
    if (parsedShifts.length === 0) {
      emptyPreviewRef.current?.focus();
    } else {
      const targetIndex = Math.min(pendingRemovalFocusIndex, parsedShifts.length - 1);
      rowRemoveButtonRefs.current[targetIndex]?.focus();
    }
    setPendingRemovalFocusIndex(null);
  }, [parsedShifts, pendingRemovalFocusIndex]);

  const handleAssistantComplete = (result: AssistantCompletion) => {
    const kind = analysis?.kind;
    setParsedShifts(result.shifts.map((shift) => ({ ...shift, sourceFormat: shift.sourceFormat ?? kind })));
    setQualityOverride(result.quality);
    setAssistantDismissed(true);
  };

  const handleStyleAssistantComplete = async (answers: AssistantAnswers) => {
    if (!file || analysis?.kind !== 'excel') return;
    const profile = buildProfileFromTokenMeanings(answers.tokenMeanings);
    try {
      await formatProfileStore.saveCandidate({
        displayName: profile.label,
        sourceType: 'tabular',
        signature: profile.signature,
        tokenAliases: profile.tokenAliases,
        codeTimes: profile.codeTimes ?? {},
        offTokens: profile.offTokens,
        employeeRowStrategy: profile.employeeRow.strategy,
        employeeRowIndex: profile.employeeRow.rowIndex ?? null,
        dayColumnMap: profile.dayColumnMap ?? null,
        tabularMemory: profile.tabular ?? null,
        parserConfig: profile.parserParams,
      });
    } catch (error) {
      console.error('[ImportModal] Format Memory: XLSX style save failed', error);
      setFormatMemoryWarning('SAVE_FAILED');
    }
    setAssistantDismissed(true);
    await runAnalysis(file, selectedContext, buildCodeOverridesFromAnswers(answers));
  };

  const applyColorResolutionToShifts = useCallback((token: string, resolution: ColorResolution) => {
    if (file && analysis?.kind === 'excel') {
      const nextResolutions: Record<string, ColorResolution> = { ...colorResolutions, [token]: resolution };
      const styleMappings = new Map<string, ShiftCodeMapping>();
      for (const [t, res] of Object.entries(nextResolutions)) {
        if (res.kind === 'ignored') {
          styleMappings.set(t.toUpperCase(), { code: t, status: 'ignore', startTime: null, endTime: null });
        } else if (res.kind === 'shift-type') {
          const countsAsWork = shiftTypeCountsAsWork(res.typeId);
          styleMappings.set(t.toUpperCase(), {
            code: t,
            status: countsAsWork ? 'work' : 'free',
            shiftTypeId: res.typeId,
            startTime: null,
            endTime: null,
          });
        }
      }
      void import('../../ingestion/adapters/xlsx-workbook').then(({ parseXlsxTeamWorkbook }) => parseXlsxTeamWorkbook(file, { styleMappings })).then((wb) => {
        if (wb.employees[0]?.shifts.length) {
          setParsedShifts(wb.employees[0].shifts.map((s) => ({ ...s, sourceFormat: 'excel' as const })));
        }
      }).catch(() => {
        // Mock file or non-blocking read failure: fallback cleanly
      });
    } else {
      setParsedShifts((current) => {
        if (resolution.kind === 'ignored') {
          return current.filter((s) => s.rawText !== token);
        }
        return current.map((s) => (s.rawText === token ? { ...s, shiftType: resolution.typeId } : s));
      });
    }
  }, [file, analysis?.kind, colorResolutions]);

  const handleColorSelect = (token: string, typeId: string) => {
    if (!typeId) {
      setColorResolutions((current) => {
        const next = { ...current };
        delete next[token];
        return next;
      });
      return;
    }
    const nextResolution: ColorResolution = { kind: 'shift-type', typeId };
    setColorResolutions((current) => ({
      ...current,
      [token]: nextResolution,
    }));
    applyColorResolutionToShifts(token, nextResolution);
  };

  const handleColorIgnore = (token: string) => {
    const nextResolution: ColorResolution = { kind: 'ignored' };
    setColorResolutions((current) => ({
      ...current,
      [token]: nextResolution,
    }));
    applyColorResolutionToShifts(token, nextResolution);
  };

  // MONTH_MISMATCH recovery: the user explicitly picks the document's period.
  const handleUseDetectedPeriod = async () => {
    const detected = analysis?.detectedContext;
    if (!file || !detected) {
      return;
    }
    setSelectedMonth(String(detected.month));
    setSelectedPeriod(String(detected.month));
    setSelectedYear(String(detected.year));
    await runAnalysis(file, detected);
  };

  // MONTH_MISMATCH recovery: keep the user's selection; anything dated
  // outside it is excluded — never imported cross-month.
  const handleUseSelectedPeriod = async () => {
    if (!analysis) {
      return;
    }
    const selected = {
      month: Number.parseInt(selectedPeriod, 10),
      year: Number.parseInt(selectedYear, 10),
    };
    const { filterShiftsToContext } = await import('../../ingestion/parsers/file');
    const filtered = filterShiftsToContext(analysis.shifts, selected);
    setAnalysis({ ...analysis, shifts: filtered });
    setParsedShifts(filtered);
    setPeriodConflictResolved(true);
  };

  const handleCancelPeriodConflict = () => {
    setAnalysis(null);
    setParsedShifts([]);
    setPeriodConflictResolved(false);
  };

  const handleConfirm = async () => {
    if (interactionLocked || diagnosisBlocking || hasUnresolvedColors || sourceIdentityBlocking || scopeNotReady || (actionableCount === 0 && !selfNotFound && !selfAmbiguous)) {
      return;
    }
    onImportStateChange?.(true);
    setConfirming(true);
    try {
    const periods = analysis?.coveredPeriods ?? [...new Map(
      parsedShifts.filter((shift) => shift.date).map((shift) => [shift.date.slice(0, 7), {
        month: Number(shift.date.slice(5, 7)) - 1,
        year: Number(shift.date.slice(0, 4)),
      }]),
    ).values()];
    const importPeriod: ImportPeriod = selectedPeriod === 'multi' || isRiuImage
      ? { kind: 'multi', periods }
      : { kind: 'single', month: Number.parseInt(selectedPeriod, 10), year: Number.parseInt(selectedYear, 10) };

    if (!isAuthenticated) {
      setAuthError(true);
      return;
    }

    // identityLocked: identity is the account's, never local guest profile
    // text — don't let a locked/read-only field write into the local profile.
    if (!identityLocked && userId) {
      const profile = loadUserProfile(userId);
      saveUserProfile(userId, {
        ...profile,
        displayName: employeeName.trim() || profile.displayName,
        employeeIdentifiers: employeeId.trim() ? [employeeId.trim()] : profile.employeeIdentifiers,
      });
    }

    // A successful import through a recognized format counts as a profile use.
    // successful_use_count only increments here — on confirmed import, never
    // on preview/match — matching the pre-existing touchFormatProfile timing.
    const matchedProfileId = quality?.profileId ?? analysis?.structure?.matchedProfile?.profile.id;
    if (matchedProfileId) {
      // Drift-safe versioning (organization sessions only — the local/guest
      // store has no version lifecycle, see LocalFormatProfileStore): the
      // template changed but the old aliases still parsed this import, so a
      // new candidate version is created instead of silently reusing/
      // overwriting the stable profile. Idempotent per FM-03: repeat drifted
      // imports of the same changed template resolve to the same candidate.
      // Note: the modal closes right after this (onClose() below on a
      // successful persisted import), so there is no surviving surface to
      // show an in-modal warning for these two — they are logged for
      // observability (section 34) rather than silently swallowed, but are
      // a known gap for a user-visible non-blocking notice (would need an
      // app-level toast outliving the modal; out of this session's scope).
      if (organizationId && analysis?.structure?.drift?.drifted) {
        void createDriftCandidate(formatProfileStore, matchedProfileId, analysis.structure.signature).catch((driftError) => {
          console.error('[ImportModal] Format Memory: createDriftCandidate failed', driftError);
        });
      } else {
        void formatProfileStore.recordUse(matchedProfileId, 'success').catch((useError) => {
          console.error('[ImportModal] Format Memory: recordUse failed', useError);
        });
      }
    }

    let shiftsToPersist = parsedShifts;
    if (file && analysis?.kind === 'excel' && Object.keys(colorResolutions).length > 0) {
      try {
        const styleMappings = new Map<string, ShiftCodeMapping>();
        for (const [t, res] of Object.entries(colorResolutions)) {
          if (res.kind === 'ignored') {
            styleMappings.set(t.toUpperCase(), { code: t, status: 'ignore', startTime: null, endTime: null });
          } else if (res.kind === 'shift-type') {
            const countsAsWork = shiftTypeCountsAsWork(res.typeId);
            styleMappings.set(t.toUpperCase(), {
              code: t,
              status: countsAsWork ? 'work' : 'free',
              shiftTypeId: res.typeId,
              startTime: null,
              endTime: null,
            });
          }
        }
        const { parseXlsxTeamWorkbook } = await import('../../ingestion/adapters/xlsx-workbook');
        const wb = await parseXlsxTeamWorkbook(file, { styleMappings });
        if (wb.employees[0]?.shifts.length) {
          shiftsToPersist = wb.employees[0].shifts.map((s) => ({ ...s, sourceFormat: 'excel' as const }));
        }
      } catch (err) {
        console.warn('[ImportModal] Failed to apply resolved colors on confirm:', err);
      }
    }

    const finalShifts: Shift[] = shiftsToPersist.filter(hasImportableShiftData).map(toDomainShift);

    // identityLocked: the selector is always the account's own identity —
    // never whatever text sits in the (now read-only) fields.
    const selector = sourceEmployee
      ? { name: sourceEmployee.name, externalId: sourceEmployee.externalEmployeeId ?? '', employeeId: sourceEmployee.id }
      : identityLocked
        ? { name: employeePreset?.name ?? '', externalId: employeePreset?.externalId ?? '' }
        : { name: employeeName.trim(), externalId: employeeId.trim() };

      const persisted = await onConfirmImport(
        finalShifts,
        importPeriod,
        selector,
        isRiuImage ? riuImageAreaId : importAreaId,
        file?.name,
        file ? await fingerprintFile(file) : undefined,
        selfImportSummary ?? undefined,
        futureImportDecision,
        analysis?.source,
      );
      if (persisted) {
        onClose();
      }
    } finally {
      setConfirming(false);
      onImportStateChange?.(false);
    }
  };

  if (!isOpen) {
    return null;
  }

  const readyShifts = parsedShifts.filter(hasImportableShiftData);
  const quality = qualityOverride ?? analysis?.quality ?? null;

  // REVIEW row highlighting: rows already flagged incomplete (??:?? / invalid)
  // plus rows linked to a warning — a warning context date, or a row whose
  // rawText carries a token flagged UNKNOWN_SHIFT_TOKEN.
  const warningDates = new Set(
    (quality?.warnings ?? [])
      .map((warning) => warning.context?.date)
      .filter((value): value is string => typeof value === 'string'),
  );
  const unknownTokens = (quality?.warnings ?? [])
    .filter((warning) => warning.code === 'UNKNOWN_SHIFT_TOKEN')
    .map((warning) => String(warning.context?.token ?? ''))
    .filter(Boolean);
  const isWarningLinkedRow = (shift: ParsedCalendarShift): boolean =>
    warningDates.has(shift.date)
    || unknownTokens.some((token) => shift.rawText.includes(token));

  // Keep the existing assistant reachable whenever the import is in one of
  // its answerable states. `diagnosis.recovery` still drives the primary
  // recovery action, but it can legitimately be occupied by another
  // diagnostic (for example MONTH_MISMATCH) while an unknown-code question
  // remains in the same analysis. The assistant must not disappear in that
  // case: it is the existing path that applies tokenAliases/offTokens/codeTimes.
  const hasXlsxStyleQuestions = analysis?.kind === 'excel'
    && analysis.questions.length > 0
    && analysis.questions.some((question) => question.kind === 'token-meaning' && question.token.startsWith(XLSX_STYLE_TOKEN_PREFIX));
  const showAssistant = !assistantDismissed
    && !hasXlsxStyleQuestions
    && (assistantSession !== null || (analysis?.kind === 'excel' && analysis.questions.length > 0))
    && analysis !== null
    && analysis.questions.length > 0
    && (diagnosis?.recovery.strategy === 'answer-question'
      || diagnosis?.state === 'NEEDS_USER_INPUT'
      || diagnosis?.state === 'BLOCKED'
      || diagnosis?.state === 'UNSUPPORTED');

  // Warnings already surfaced as structured diagnostics are not repeated.
  const DIAGNOSTIC_COVERED_WARNINGS = new Set(['UNKNOWN_SHIFT_TOKEN', 'PARTIAL_EXTRACTION', 'MULTIPLE_EMPLOYEE_MATCHES', 'UNSUPPORTED_SECTION']);
  const secondaryWarnings = (quality?.warnings ?? []).filter((warning) => !DIAGNOSTIC_COVERED_WARNINGS.has(warning.code));
  const visibleWarnings = secondaryWarnings.slice(0, MAX_VISIBLE_WARNINGS);
  const hiddenWarningCount = Math.max(0, secondaryWarnings.length - MAX_VISIBLE_WARNINGS);

  const periodLabel = (period: CalendarImportContext): string =>
    `${monthOptions[period.month] ?? String(period.month + 1)} ${period.year}`;
  const detectedPeriodLabel = selectedPeriod === 'multi' && analysis?.coveredPeriods?.length
    ? `${t('importModal.multiPeriod')} · ${monthOptions[analysis.coveredPeriods[0].month]}–${monthOptions[analysis.coveredPeriods[analysis.coveredPeriods.length - 1].month]} ${analysis.coveredPeriods[0].year}`
    : selectedContext ? periodLabel(selectedContext) : null;

  const diagnosticVars = (diagnostic: ImportDiagnosis['diagnostics'][number]): Record<string, string | number> => {
    if (diagnostic.code === 'MONTH_MISMATCH' && diagnosis && analysis?.detectedContext) {
      return {
        selected: periodLabel({ month: Number(diagnostic.details?.selectedMonth), year: Number(diagnostic.details?.selectedYear) }),
        detected: periodLabel(analysis.detectedContext),
      };
    }
    return diagnostic.details ?? {};
  };

  return (
    <div className={`modal-overlay import-modal-overlay${interactionLocked ? ' app--busy' : ''}`} data-import-modal>
      <div className="modal-content import-modal" role="dialog" aria-modal="true" aria-busy={interactionLocked} aria-label={t('importModal.title')} style={{ maxWidth: '1380px', width: '96vw', display: 'flex', flexDirection: 'column' }}>
        <button
          type="button"
          className="theme-toggle"
          disabled={interactionLocked}
          onClick={() => { if (!interactionLocked) onClose(); }}
          aria-label={t('importModal.closeAria')}
          style={{ position: 'absolute', top: 'var(--space-md)', right: 'var(--space-md)' }}
        >
          <X size={18} />
        </button>

        <fieldset className="import-modal__form" disabled={interactionLocked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: 'flex', flexDirection: 'column', flex: 1 }}>
        <div className="import-modal__header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', marginBottom: '12px', paddingRight: '36px' }}>
          <div>
            <h2 style={{ fontSize: '1.5rem', fontWeight: '800', margin: 0 }}>{t('importModal.title')}</h2>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('importModal.individualFlow')}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            <button
              className="btn-outline modal-reset-button"
              onClick={resetImportState}
              disabled={!canStartFreshImport || interactionLocked}
              style={{ padding: '8px 12px', fontWeight: 700 }}
            >
              {t('importModal.newImport')}
            </button>
          </div>
        </div>

        <div className="import-modal__content import-modal-grid" style={{ display: 'grid', gridTemplateColumns: 'minmax(320px, 0.9fr) minmax(0, 1.1fr)', gap: '18px', flex: 1, overflow: 'hidden' }}>
          <div className="import-modal__left import-modal-left" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-start', gap: '10px', minWidth: 0, overflow: 'hidden' }}>
            {parsedShifts.length > 0 && (
              <div
                className="import-modal-identity-summary"
                data-testid="import-identity-summary"
                style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px', minWidth: 0 }}
              >
                <span style={{ fontSize: '0.8rem', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {[file?.name, employeeName, detectedPeriodLabel].filter(Boolean).join(' · ')}
                </span>
                <button
                  type="button"
                  data-testid="import-identity-toggle"
                  className="btn-outline"
                  aria-expanded={identitySummaryExpanded}
                  onClick={() => setIdentitySummaryExpanded((expanded) => !expanded)}
                  style={{ padding: '6px 10px', fontSize: '0.76rem', fontWeight: 700, flexShrink: 0 }}
                >
                  {t(identitySummaryExpanded ? 'importModal.identityCollapse' : 'importModal.identityExpand')}
                </button>
              </div>
            )}
            <div
              className={`import-modal-identity-detail${identitySummaryExpanded ? ' import-modal-identity-detail--expanded' : ''}`}
              style={{ flexDirection: 'column', gap: '10px', minWidth: 0 }}
            >
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                <span>{t('importModal.nameLabel')}</span>
                {identityLocked ? (
                  <span
                    style={{ padding: '10px 12px', fontWeight: 700, color: 'var(--text-primary)' }}
                    data-testid="import-employee-name-locked"
                  >
                    {employeeName}
                  </span>
                ) : (
                  <input className="modal-input" type="text" value={employeeName} onChange={(event) => setEmployeeName(event.target.value)} placeholder={t('importModal.namePlaceholder')} readOnly={employeeTargetFixed} data-testid="import-target-name" style={{ padding: '10px 12px' }} />
                )}
              </label>

              {!identityLocked && (
                <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  <span>{t('importModal.idLabel')}</span>
                  <input className="modal-input" type="text" value={employeeId} onChange={(event) => setEmployeeId(event.target.value)} placeholder={t('importModal.idPlaceholder')} readOnly={employeeTargetFixed} data-testid="import-target-id" style={{ padding: '10px 12px' }} />
                </label>
              )}

              <ModalSelect
                label={t('importModal.monthLabel')}
                value={selectedPeriod}
                options={[...monthSelectOptions, { value: 'multi', label: t('importModal.multiPeriod') }]}
                disabled={interactionLocked}
                onChange={(value) => {
                  setSelectedPeriod(value);
                  if (value !== 'multi') setSelectedMonth(value);
                }}
              />

              <ModalSelect label={t('importModal.yearLabel')} value={selectedYear} options={yearSelectOptions} onChange={setSelectedYear} disabled={interactionLocked} />

              {detectedPeriodLabel && (
                <span data-testid="import-detected-period" style={{ gridColumn: '1 / -1', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  {detectedPeriodLabel}
                </span>
              )}

              {/* Area context: 1 area → fixed read-only context; 2+ → ADMIN
                  chooses, other roles see their own area as read-only text.
                  0 areas → no area UI at all. */}
              {areas.length === 1 && (
                <span data-testid="import-area-context" style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  <span>{t('areas.contextLabel')}</span>
                  <span style={{ padding: '10px 0', fontWeight: 700, color: 'var(--text-primary)' }}>{areas[0].name}</span>
                </span>
              )}
              {areas.length >= 2 && allowAreaChoice && !isRiuImage && (
                <ModalSelect
                  label={t('importModal.areaLabel')}
                  value={importAreaId ?? ''}
                  options={areaSelectOptions}
                  onChange={(value) => setImportAreaId(value || null)}
                  disabled={interactionLocked}
                />
              )}
              {areas.length >= 2 && isRiuImage && (
                <span>{t('areas.contextLabel')} · {areas.find((area) => area.id === riuImageAreaId)?.name}</span>
              )}
              {areas.length >= 2 && !isRiuImage && !allowAreaChoice && currentAreaName && (
                <span data-testid="import-area-context" style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  <span>{t('areas.contextLabel')}</span>
                  <span style={{ padding: '10px 0', fontWeight: 700, color: 'var(--text-primary)' }}>{currentAreaName}</span>
                </span>
              )}
            </div>

            <button
              className="import-upload-zone"
              onClick={() => !interactionLocked && fileInputRef.current?.click()}
              disabled={interactionLocked}
              style={{
                border: '2px dashed var(--glass-border)',
                borderRadius: '14px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: interactionLocked ? 'not-allowed' : 'pointer',
                gap: '8px',
                padding: '14px 14px',
                minHeight: '108px',
                background: 'transparent',
                minWidth: 0,
                overflow: 'hidden',
                width: '100%',
                boxSizing: 'border-box',
                alignSelf: 'stretch',
              }}
            >
              <div style={{ background: 'var(--glass-bg)', padding: '12px', borderRadius: '50%' }}>
                <Upload size={28} color="var(--color-accent)" />
              </div>
              <div style={{ textAlign: 'center', minWidth: 0 }}>
                <p style={{ fontWeight: '700', margin: 0 }}>{t('importModal.uploadTitle')}</p>
                <p style={{ fontSize: '0.78rem', opacity: 0.6, margin: '4px 0 0', overflowWrap: 'anywhere' }}>
                  {importFormatsDisplayLine()}
                </p>
              </div>
            </button>

            {file && (
              <div
                className="import-file-summary"
                style={{
                  borderRadius: '12px',
                  border: '1px solid var(--glass-border)',
                  background: 'var(--panel-muted-bg)',
                  padding: '8px 10px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  minWidth: 0,
                  overflow: 'hidden',
                  width: '100%',
                  boxSizing: 'border-box',
                  alignSelf: 'stretch',
                }}
              >
                <FileText size={22} color="var(--color-accent)" />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: '0.82rem', fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {file.name}
                  </div>
                  <div style={{ fontSize: '0.72rem', opacity: 0.64 }}>
                    {t('importModal.fileSummary')}{detectedFormat ? t('importModal.formatSuffix', { format: detectedFormat }) : ''}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={interactionLocked}
                  onClick={resetImportState}
                  aria-label={t('importModal.removeFileAria')}
                  style={{ background: 'var(--danger-bg-strong)', border: 'none', padding: '6px', borderRadius: '8px', cursor: 'pointer', flexShrink: 0 }}
                >
                  <Trash2 size={16} color="white" />
                </button>
              </div>
            )}

            <input ref={fileInputRef} type="file" hidden accept={importAcceptAttribute()} onChange={handleFileChange} />
            {isRiuImage && (
              <label>
                {t('importModal.riuImageSourceName')}
                <input className="modal-input" value={riuSourceName} disabled={loading || interactionLocked}
                  onChange={(event) => {
                    setRiuSourceName(event.target.value);
                    setRiuImageError(false);
                    setAnalysis(null);
                    setParsedShifts([]);
                  }} />
              </label>
            )}
            {isRiuImage && riuImageError && <p role="alert">{t('importModal.riuImageError')}</p>}
            {isRiuImage && !loading && parsedShifts.length > 0 && (
              <button
                type="button"
                className="btn-outline"
                disabled={interactionLocked}
                onClick={async () => {
                  setRiuExcelError(false);
                  try {
                    const { buildRiuWorkbook } = await import('../../ingestion/adapters/riu-workbook');
                    const shifts = parsedShifts.filter((shift) => shift.isValid !== false);
                    const externalId = employeePreset?.externalId ?? '';
                    const buffer = await buildRiuWorkbook(shifts, {
                      name: employeePreset?.name || riuSourceName.trim(),
                      externalId,
                      area: areas.find((area) => area.id === riuImageAreaId)?.name ?? '',
                    });
                    const months = shifts.map((shift) => shift.date.slice(0, 7)).sort();
                    const link = document.createElement('a');
                    link.href = URL.createObjectURL(new Blob([buffer], {
                      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    }));
                    link.download = `Turnos_RIU_${externalId || 'empleado'}_${months[0]}_${months.at(-1)}.xlsx`;
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(link.href), 0);
                  } catch {
                    setRiuExcelError(true);
                  }
                }}
              >
                {t('importModal.riuExcelDownload')}
              </button>
            )}
            {isRiuImage && riuExcelError && <p role="alert">{t('importModal.riuExcelError')}</p>}


            <div style={{ minWidth: 0, width: '100%', flexShrink: 0 }}>
              <button
                className="btn-gold import-process-button"
                disabled={!file || loading || diagnosisBlocking || interactionLocked || (isRiuImage && !riuSourceName.trim())}
                aria-busy={loading}
                onClick={handleStartImport}
                style={{
                  padding: '14px 16px',
                  opacity: !file || loading || diagnosisBlocking ? 0.5 : 1,
                  width: '100%',
                  minHeight: '52px',
                  fontSize: '0.98rem',
                  fontWeight: 800,
                  boxSizing: 'border-box',
                }}
              >
                {loading ? (
                  <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', minWidth: 0 }}>
                    <Loader2 size={18} className="icon-spin" style={{ flexShrink: 0 }} />
                    {/* The VLM-analyzing label is a full sentence: it must
                        wrap and grow the button, never clip mid-word. */}
                    <span style={{ whiteSpace: 'normal', textAlign: 'center', lineHeight: 1.3, minWidth: 0 }}>
                      {vlmStage === 'analyzing'
                        ? t('importModal.vlmAnalyzing')
                        : detectedFormat ? t('importModal.processingFormat', { format: detectedFormat }) : t('importModal.processing')}
                    </span>
                  </span>
                ) : t('importModal.process')}
              </button>
            </div>
            </div>
          </div>

          <div className="import-modal__shifts-panel import-modal-right" style={{ display: 'flex', flexDirection: 'column', background: 'var(--panel-muted-bg)', borderRadius: '16px', padding: '16px', overflow: 'hidden', minWidth: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <h3 style={{ fontSize: '1rem', fontWeight: '700', color: 'var(--color-accent)' }}>{t('importModal.detected')}</h3>
              <span style={{ fontSize: '0.75rem', opacity: 0.6 }}>
                {scanTime ? t('importModal.foundWithTime', { count: parsedShifts.length, seconds: scanTime }) : t('importModal.found', { count: parsedShifts.length })}
              </span>
            </div>

            {/* CX-F01 (UXR-F2-M01), 844x390 arm: quality chips, diagnostics
                and the format assistant used to be fixed-size siblings of
                the row list within the same ~100px budget the short-landscape
                panel actually has — on their own they already exceeded it,
                squeezing the list to nothing even after §M01's other fixes.
                They get the same shrink-and-scroll treatment as
                import-modal-review-extra below, only at that extreme height
                (see the (max-height:420px) rule) — never hidden outright,
                since a blocking diagnostic living in here is exactly what
                must stay visible (DO_NOT_BREAK: avisos de filas excluidas). */}
            <div className="import-modal-review-status">
            {diagnosis && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' }}>
                <span
                  data-testid="import-quality-state"
                  style={{
                    ...STATE_CHIP_STYLES[diagnosis.state],
                    borderRadius: '999px',
                    padding: '4px 12px',
                    fontSize: '0.72rem',
                    fontWeight: 800,
                  }}
                >
                  {t(STATE_I18N_KEYS[diagnosis.state])}
                </span>
                {parsedShifts.some((shift) => shift.sourceFormat?.endsWith('+vlm')) && (
                  <span
                    data-testid="import-visual-analysis-badge"
                    style={{
                      background: 'var(--info-bg)',
                      border: '1px solid var(--info-border)',
                      color: 'var(--text-muted)',
                      borderRadius: '999px',
                      padding: '4px 12px',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                    }}
                  >
                    {t('importModal.visualAnalysisBadge')}
                  </span>
                )}
                {analysis?.structure?.matchedProfile && (
                  <span
                    style={{
                      background: 'var(--info-bg)',
                      border: '1px solid var(--info-border)',
                      color: 'var(--text-muted)',
                      borderRadius: '999px',
                      padding: '4px 12px',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                    }}
                  >
                    {t('quality.profileRecognized', { label: analysis.structure.matchedProfile.profile.label })}
                  </span>
                )}
              </div>
            )}

            {diagnosis && diagnosis.diagnostics.length > 0 && (
              <div
                data-testid="import-diagnostics"
                style={{
                  margin: '0 0 10px',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  border: `1px solid ${diagnosisBlocking ? 'var(--danger-border)' : 'var(--glass-border)'}`,
                  background: diagnosisBlocking ? 'var(--danger-bg)' : 'var(--panel-muted-bg)',
                  fontSize: '0.8rem',
                  lineHeight: 1.5,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                }}
              >
                {diagnosis.diagnostics.map((diagnostic, diagnosticIndex) => (
                  <div key={`${diagnostic.code}-${diagnosticIndex}`}>
                    <p style={{ margin: 0 }}>
                      {diagnostic.code === 'UNKNOWN_SHIFT_CODES' && hasXlsxStyleQuestions
                        ? t('diagnosis.unknownCodes.colorMessage')
                        : t(diagnostic.messageKey, diagnosticVars(diagnostic))}
                    </p>
                    {diagnostic.affectedDays && diagnostic.affectedDays.length > 0 && (
                      <p style={{ margin: '2px 0 0', opacity: 0.85 }}>
                        {t('diagnosis.unknownCodes.daysList', { days: diagnostic.affectedDays.join(', ') })}
                      </p>
                    )}
                  </div>
                ))}
                {diagnosis.summary.unresolvedDays.length > 0 && diagnosis.state === 'PARTIAL' && (
                  <p style={{ margin: 0 }}>
                    {t('diagnosis.partial.daysList', {
                      count: diagnosis.summary.unresolvedDays.length,
                      days: diagnosis.summary.unresolvedDays.join(', '),
                    })}
                  </p>
                )}
                {diagnosisBlocking && (
                  <p style={{ margin: 0, fontWeight: 700 }}>{t('diagnosis.nothingImported')}</p>
                )}
                {monthMismatch && analysis?.detectedContext && (
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' }}>
                    <button
                      type="button"
                      className="btn-gold"
                      style={{ padding: '8px 12px', minHeight: 'auto', fontWeight: 700 }}
                      onClick={handleUseSelectedPeriod}
                    >
                      {t('diagnosis.monthMismatch.usePeriod', {
                        period: periodLabel({ month: Number.parseInt(selectedMonth, 10), year: Number.parseInt(selectedYear, 10) }),
                      })}
                    </button>
                    <button
                      type="button"
                      className="btn-outline"
                      style={{ padding: '8px 12px', minHeight: 'auto', fontWeight: 700 }}
                      onClick={() => void handleUseDetectedPeriod()}
                    >
                      {t('diagnosis.monthMismatch.usePeriod', { period: periodLabel(analysis.detectedContext) })}
                    </button>
                    <button
                      type="button"
                      className="btn-outline"
                      style={{ padding: '8px 12px', minHeight: 'auto' }}
                      onClick={handleCancelPeriodConflict}
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {hasXlsxStyleQuestions && unknownColorTokens.length > 0 && (
              <div
                data-testid="unknown-color-resolutions"
                style={{
                  margin: '0 0 12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                  maxHeight: '260px',
                  overflowY: 'auto',
                  flexShrink: 0,
                }}
              >
                <h4
                  style={{
                    margin: '0 0 2px',
                    fontSize: '0.85rem',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                  }}
                >
                  {locale === 'en' ? 'Classify detected colors' : 'Clasificar colores detectados'}
                </h4>
                {unknownColorTokens.map((token, index) => {
                  const rawHex = token.slice(XLSX_STYLE_TOKEN_PREFIX.length);
                  const swatchHex = /^[0-9A-F]{6}$/i.test(rawHex)
                    ? `#${rawHex}`
                    : /^[0-9A-F]{8}$/i.test(rawHex)
                      ? `#${rawHex.slice(2)}`
                      : rawHex;
                  const resolution = colorResolutions[token];
                  const colorIndex = index + 1;
                  return (
                    <div
                      key={token}
                      data-testid="unknown-color-row"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '12px',
                        padding: '10px 12px',
                        borderRadius: '10px',
                        border: '1px solid var(--glass-border)',
                        background: 'var(--panel-muted-bg)',
                        flexWrap: 'wrap',
                        flexShrink: 0,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span
                          data-testid="color-swatch"
                          role="img"
                          aria-label={`Color detectado ${colorIndex}`}
                          style={{
                            width: '24px',
                            height: '24px',
                            borderRadius: '4px',
                            backgroundColor: swatchHex,
                            border: '1px solid var(--glass-border)',
                            display: 'inline-block',
                            flexShrink: 0,
                          }}
                        />
                        <span style={{ fontSize: '0.85rem', fontWeight: 600 }}>
                          Color detectado {colorIndex}
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                          <span>Tipo de turno:</span>
                          <select
                            className="modal-input"
                            aria-label={`Tipo de turno`}
                            value={resolution?.kind === 'shift-type' ? resolution.typeId : ''}
                            onChange={(e) => handleColorSelect(token, e.target.value)}
                            style={{ padding: '6px 10px', fontSize: '0.8rem', minWidth: '150px' }}
                          >
                            <option value="">Seleccionar…</option>
                            {activeShiftTypes.map((type) => (
                              <option key={type.id} value={type.id}>
                                {translateShiftTypeLabel(type.id, locale, type.label)}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          type="button"
                          className={resolution?.kind === 'ignored' ? 'btn-gold' : 'btn-outline'}
                          onClick={() => handleColorIgnore(token)}
                          style={{ padding: '6px 12px', minHeight: 'auto', fontSize: '0.8rem', fontWeight: 600 }}
                        >
                          Ignorar este color
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {visibleWarnings.length > 0 && (
              <ul style={{ margin: '0 0 10px', padding: '0 0 0 18px', fontSize: '0.76rem', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                {visibleWarnings.map((warning, warningIndex) => (
                  <li key={`${warning.code}-${warningIndex}`}>
                    {t(WARNING_I18N_KEYS[warning.code], warning.context)}
                  </li>
                ))}
                {hiddenWarningCount > 0 && (
                  <li>{t('quality.moreWarnings', { count: hiddenWarningCount })}</li>
                )}
              </ul>
            )}

            {identityLocked && selfImportSummary && (
              <div
                data-testid="self-import-summary"
                role="status"
                style={{
                  margin: '0 0 10px',
                  padding: '10px 12px',
                  border: '1px solid var(--glass-border)',
                  borderRadius: 10,
                  background: 'var(--panel-muted-bg)',
                  fontSize: '0.78rem',
                  lineHeight: 1.5,
                }}
              >
                <div>{t('importModal.selfImportSummary', {
                  totalRows: selfImportSummary.totalRows,
                  ownRows: selfImportSummary.ownRows,
                  ignoredRows: selfImportSummary.ignoredRows,
                  unidentifiedRows: selfImportSummary.unidentifiedRows,
                })}</div>
                {selfImportSummary.futureOwnRows > 0 && (
                  <div style={{ color: 'var(--color-gold)', marginTop: 3 }}>
                    {t('importModal.selfImportFutureExcluded', { count: selfImportSummary.futureOwnRows })}
                  </div>
                )}
              </div>
            )}

            {showAssistant && analysis && (
              <div style={{ overflowY: 'auto', minHeight: 0 }}>
                <ProfileAssistantPanel
                  questions={analysis.questions}
                  items={assistantSession?.items ?? []}
                  context={analysis.context}
                  analysis={analysis.structure !== null && assistantSession ? assistantSession.itemAnalysis : null}
                  table={analysis.table ?? null}
                  selector={buildSelector()}
                  onComplete={handleAssistantComplete}
                  styleOnly={analysis.kind === 'excel' && analysis.structure === null && analysis.questions.length > 0}
                  onStyleComplete={handleStyleAssistantComplete}
                  onCancel={() => setAssistantDismissed(true)}
                  store={formatProfileStore}
                  onSaveCandidateError={() => setFormatMemoryWarning('SAVE_FAILED')}
                />
              </div>
            )}

            {formatMemoryWarning && (
              <p
                role="status"
                style={{ margin: '0 0 10px', fontSize: '0.76rem', color: 'var(--color-gold)', lineHeight: 1.5 }}
              >
                {t(formatMemoryWarning === 'SAVE_FAILED'
                  ? 'importModal.formatMemorySaveFailed'
                  : 'importModal.formatMemoryUnavailable')}
              </p>
            )}
            </div>

            <div className="import-modal__shifts-list" style={{ border: '1px solid var(--glass-border)', borderRadius: '12px' }}>
              {parsedShifts.length > 0 ? (
                <table className="import-row-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.875rem' }}>
                  <thead style={{ position: 'sticky', top: 0, background: 'var(--table-head-bg)', zIndex: 10 }}>
                    <tr>
                      <th style={{ padding: '12px', textAlign: 'left', borderBottom: '1px solid var(--glass-border)' }}>{t('importModal.colDate')}</th>
                      <th style={{ padding: '12px', textAlign: 'left', borderBottom: '1px solid var(--glass-border)' }}>{t('importModal.colOrigin')}</th>
                      <th style={{ padding: '12px', textAlign: 'left', borderBottom: '1px solid var(--glass-border)' }}>{t('importModal.colType')}</th>
                      <th style={{ padding: '12px', textAlign: 'left', borderBottom: '1px solid var(--glass-border)' }}>{t('importModal.colStart')}</th>
                      <th style={{ padding: '12px', textAlign: 'left', borderBottom: '1px solid var(--glass-border)' }}>{t('importModal.colEnd')}</th>
                      <th style={{ padding: '12px', textAlign: 'center', borderBottom: '1px solid var(--glass-border)' }}>
                        <span className="sr-only">{t('importModal.colActions')}</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {parsedShifts.map((shift, index) => {
                      const isNonWorking = isNonWorkingShift(shift);
                      const incomplete = !isNonWorking && (shift.startTime === '??:??' || shift.endTime === '??:??');
                      // Under REVIEW, also highlight rows tied to a warning
                      // (warning date context / unknown token in the raw cell).
                      const needsAttention = incomplete || (quality?.state === 'REVIEW' && isWarningLinkedRow(shift));
                      const rowNumber = index + 1;
                      // §2.0.1 (Fase 1 carryover): identify the row by its
                      // own date when it has one — stable across inserts/
                      // deletes, unlike the positional ordinal, which is
                      // exactly why the label used to go stale on delete.
                      const rowLabel = ISO_DATE_RE.test(shift.date)
                        ? t('importModal.rowLabelByDate', { date: shift.date })
                        : t('importModal.rowLabelByOrdinal', { row: rowNumber });
                      return (
                        <tr key={index} style={{ borderBottom: '1px solid var(--border-soft)', background: needsAttention ? 'var(--danger-row-bg)' : 'transparent' }}>
                          <td style={{ padding: '8px' }}>
                            <span className="import-row-card-label">{t('importModal.colDate')}</span>
                            <input type="text" className="modal-input" aria-label={t('importModal.rowDateAria', { rowLabel })} value={shift.date} onChange={(event) => handleUpdateShift(index, 'date', event.target.value)} style={{ padding: '6px', fontSize: '0.8rem' }} />
                          </td>
                          <td style={{ padding: '8px' }}>
                            <span className="import-row-card-label">{t('importModal.colOrigin')}</span>
                            <input
                              type="text"
                              className="modal-input"
                              aria-label={t('importModal.rowOriginAria', { rowLabel })}
                              value={shift.sourceFormat ? getImportFormatLabel(shift.sourceFormat) : (detectedFormat ?? '')}
                              readOnly
                              style={{ padding: '6px', fontSize: '0.8rem', opacity: 0.85 }}
                            />
                          </td>
                          <td style={{ padding: '8px' }}>
                            <span className="import-row-card-label">{t('importModal.colType')}</span>
                            <input type="text" className="modal-input" aria-label={t('importModal.rowTypeAria', { rowLabel })} value={shift.shiftType ?? ''} onChange={(event) => handleUpdateShift(index, 'shiftType', event.target.value)} style={{ padding: '6px', fontSize: '0.8rem' }} />
                          </td>
                          <td style={{ padding: '8px' }}>
                            <span className="import-row-card-label">{t('importModal.colStart')}</span>
                            <input
                              type="text"
                              className="modal-input"
                              aria-label={t('importModal.rowStartAria', { rowLabel })}
                              value={isNonWorking && shift.startTime === '??:??' ? '' : shift.startTime}
                              onChange={(event) => handleUpdateShift(index, 'startTime', event.target.value)}
                              style={{ padding: '6px', fontSize: '0.8rem', color: !isNonWorking && shift.startTime === '??:??' ? 'var(--danger)' : 'inherit' }}
                            />
                          </td>
                          <td style={{ padding: '8px' }}>
                            <span className="import-row-card-label">{t('importModal.colEnd')}</span>
                            <input
                              type="text"
                              className="modal-input"
                              aria-label={t('importModal.rowEndAria', { rowLabel })}
                              value={isNonWorking && shift.endTime === '??:??' ? '' : shift.endTime}
                              onChange={(event) => handleUpdateShift(index, 'endTime', event.target.value)}
                              style={{ padding: '6px', fontSize: '0.8rem', color: !isNonWorking && shift.endTime === '??:??' ? 'var(--danger)' : 'inherit' }}
                            />
                          </td>
                          <td style={{ padding: '8px', textAlign: 'center' }}>
                            <button
                              type="button"
                              ref={(el) => { rowRemoveButtonRefs.current[index] = el; }}
                              aria-label={t('importModal.removeRowAria', { rowLabel })}
                              disabled={interactionLocked}
                              onClick={() => handleRemoveShift(index)}
                              style={{ color: 'var(--danger)', padding: '6px' }}
                            >
                              <Trash2 size={16} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <div ref={emptyPreviewRef} tabIndex={-1} role="status" style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', opacity: 0.3, padding: '16px', textAlign: 'center' }}>
                  <FileText size={40} />
                  {/* GN-06: zero importable shifts is an explicit state with a
                      reason — never a silent "Correcto" 0/0. */}
                  <p style={{ marginTop: '12px' }}>
                    {selfAmbiguous
                      ? t('importModal.selfAmbiguous')
                      : selfNotFound
                      ? t('importModal.selfNotFound')
                      : diagnosis?.diagnostics.some((diagnostic) => diagnostic.code === 'NO_SHIFTS_FOUND')
                        ? t('diagnosis.noShifts.title')
                        : diagnosis?.state === 'UNSUPPORTED' || diagnosis?.state === 'FAILED'
                          ? t(STATE_I18N_KEYS[diagnosis.state])
                          : t('importModal.emptyStateHint')}
                  </p>
                  {(selfNotFound || selfAmbiguous) && (
                    <p style={{ marginTop: '6px', fontSize: '0.8rem', opacity: 0.8 }}>
                      {t(selfAmbiguous ? 'importModal.selfAmbiguousHint' : 'importModal.selfNotFoundHint')}
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* CX-F01 (UXR-F2-M01): this block — diff/temporal badges, the
                future-import consent fieldset, and the empty-result notices
                — used to compete with the row list above for the same fixed
                height, squeezing the list to a couple of px on narrow
                viewports even after collapsing the identity block. It gets
                its own scroll region below 768px instead (never clipped —
                the future-consent choice is required reading, per
                DO_NOT_BREAK) so the row list keeps its min-height floor. */}
            <div className="import-modal-review-extra">
            {readyShifts.length > 0 && diffReady && importDiff && (
              <div className="import-modal-review-counts" style={{ marginTop: '12px', fontSize: '0.78rem', color: 'var(--text-subtle)', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                {importDiff.new.length > 0 && <span>{t('importModal.diffNew', { count: importDiff.new.length })}</span>}
                {importDiff.changed.length > 0 && <span>{t(importDiff.changed.length === 1 ? 'importModal.diffChangedOne' : 'importModal.diffChanged', { count: importDiff.changed.length })}</span>}
                {importDiff.unchanged.length > 0 && <span>{t('importModal.diffUnchanged', { count: importDiff.unchanged.length })}</span>}
                {temporalSummary.historical > 0 && <span data-testid="import-historical-count">{t('importModal.temporalHistorical', { count: temporalSummary.historical })}</span>}
                {effectiveTemporalSummary.includedForPlanning > 0 && (
                  <span data-testid="import-future-count">
                    {t('importModal.temporalFutureDraft', { count: effectiveTemporalSummary.includedForPlanning })}
                  </span>
                )}
                {effectiveTemporalSummary.includedForPlanning === 0 && effectiveTemporalSummary.excludedByRole > 0 && (
                  <span data-testid="import-future-count">
                    {t('importModal.temporalFutureExcluded', { count: effectiveTemporalSummary.excludedByRole })}
                  </span>
                )}
              </div>
            )}
            {parsedShifts.length > 0 && !diffReady && (
              <p role="status" data-testid="import-diff-state" data-diff-status={diffStatus} style={{ margin: '12px 0 0', fontSize: '0.82rem', color: 'var(--text-subtle)' }}>
                {t(`importModal.diffPending.${diffStatus}`)}
              </p>
            )}

            {analysis?.source && analysis.source.kind !== 'UNKNOWN' && (
              <div role="status" data-testid="import-source-summary" data-source-kind={analysis.source.kind} style={{ marginTop: '12px', padding: '12px', border: '1px solid var(--glass-border)', borderRadius: '10px', display: 'grid', gap: '4px', fontSize: '0.86rem' }}>
                <strong>{t('importModal.sourceSummaryTitle')}: {t(`importModal.sourceKind.${analysis.source.kind}`)}</strong>
                {parsedShifts.length > 0 && (
                  <span>{t('importModal.sourcePeriod', { period: `${[...parsedShifts].map((shift) => shift.date).sort()[0]} → ${[...parsedShifts].map((shift) => shift.date).sort().slice(-1)[0]}` })}</span>
                )}
                <span>{t(temporalSummary.historical > 0 && temporalSummary.future > 0 ? 'importModal.sourceContent.MIXED' : temporalSummary.future > 0 ? 'importModal.sourceContent.FUTURE' : 'importModal.sourceContent.HISTORICAL')}</span>
                <span data-testid="import-source-description">{t(`importModal.sourceDescription.${analysis.source.kind}`)}</span>
                {temporalSummary.future > 0 && !identityLocked && <span className="import-source-usage">{t('importModal.sourceUsageFuture')}</span>}
                {sourceAnnotationCounts.dcf + sourceAnnotationCounts.comments > 0 && <span>{t('importModal.sourceAnnotations', { dcf: sourceAnnotationCounts.dcf, comments: sourceAnnotationCounts.comments })}</span>}
              </div>
            )}
            {analysis?.source?.system && analysis.source.identifier && (
              <SourceIdentityPanel
                sourceSystem={analysis.source.system}
                identifier={analysis.source.identifier}
                documentName={analysis.source.employeeName || employeeName}
                canPickManually={canAssociateIdentity && !identityLocked}
                lockedEmployeeId={identityLocked ? lockedEmployeeId : null}
                onResolved={setSourceEmployee}
              />
            )}

            {temporalSummary.future > 0 && (
              identityLocked ? (
                <div
                  role="status"
                  data-testid="import-self-future-notice"
                  style={{ marginTop: '12px', padding: '12px', border: '1px solid var(--glass-border)', borderRadius: '10px', color: 'var(--text-muted)', lineHeight: 1.45 }}
                >
                  {t(temporalSummary.historical > 0 ? 'importModal.selfFutureMixed' : 'importModal.selfFutureOnly')}
                </div>
              ) : (
                <FutureImportConsent
                  decision={futureImportDecision}
                  onChange={chooseDecision}
                  testId="import-future-consent"
                  historicalCount={temporalSummary.historical}
                  futureCount={temporalSummary.future}
                  preview={planPreview}
                  previewLoading={planPreviewLoading}
                />
              )
            )}

            {diffReady && importDiff && parsedShifts.length > 0 && actionableCount === 0 && !hasUnresolvedColors && !diagnosisBlocking && (
              temporalSummary.historical === 0 && temporalSummary.future > 0 && futureImportDecision === 'historical-only' ? (
                <p role="status" style={{ margin: '8px 0 0', fontSize: '0.78rem', color: 'var(--text-muted)', textAlign: 'center' }}>
                  {t('importModal.noHistoricalInFile')}
                </p>
              ) : (
                <div role="alert" className="import-modal-review-notice" style={{ margin: '8px 0 0', textAlign: 'center' }}>
                  <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                    {t('importModal.noNewShifts')}
                  </p>
                  <p style={{ margin: '4px 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                    {t('importModal.allDetectedExist', { count: importDiff.unchanged.length > 0 ? importDiff.unchanged.length : parsedShifts.length })}
                  </p>
                  <p style={{ margin: '2px 0 0', fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    {t('importModal.alreadyImported', { count: importDiff.unchanged.length > 0 ? importDiff.unchanged.length : parsedShifts.length })}
                  </p>
                </div>
              )
            )}
            </div>

          </div>
        </div>
        </fieldset>
        <div className="import-modal__footer">
          {(!isAuthenticated || authError) && (
            <p role="alert" data-testid="import-auth-required" style={{ margin: '0 0 8px', fontSize: '0.78rem', color: 'var(--color-gold)', textAlign: 'center' }}>
              {t('importModal.authRequired')}
            </p>
          )}
          <button
            className="btn-gold import-process-button"
            disabled={!isAuthenticated || sourceIdentityBlocking || scopeNotReady || (actionableCount === 0 && !selfNotFound && !selfAmbiguous) || loading || diagnosisBlocking || hasUnresolvedColors || confirming || isImporting}
            aria-busy={interactionLocked}
            onClick={() => void handleConfirm()}
            style={{ width: '100%', minHeight: '48px', fontSize: '1rem', cursor: interactionLocked ? 'wait' : undefined }}
          >
            <span aria-live="polite" data-import-progress tabIndex={interactionLocked ? -1 : undefined}>
              {interactionLocked ? t('importModal.importing') : isAuthenticated ? t(confirmButtonKey, confirmButtonValues) : t('importModal.authRequired')}
            </span>
          </button>
          {(diagnosisBlocking || hasUnresolvedColors) && (
            <p style={{ margin: '8px 0 0', fontSize: '0.75rem', color: 'var(--danger)', textAlign: 'center' }}>
              {t('diagnosis.confirmBlocked')}
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
