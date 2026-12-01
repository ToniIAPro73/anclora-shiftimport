import { useCallback, useEffect, useState } from 'react';
import '../scheduling/StaleAssignment.css';
import { AlertTriangle, Lock } from 'lucide-react';
import { loadDayHistory, reconcileCalendarDayRemote, type RemoteDayHistory } from '../../lib/remote';
import { ApiError } from '../../lib/session';
import { useI18n } from '../../lib/use-i18n';
import { classifyReason, dayChangeDelta, hasSemanticDayChange, normalizeChangeRows, uniqueKeepOptions } from './reconciliation-display';

interface DayProvenancePanelProps {
  employeeId: string;
  date: string;
  canReconcile: boolean;
  /** OWNER/ADMIN only: replacing an approved vacation with an import proposal is an audited override. */
  canOverrideProtectedAbsence?: boolean;
  onChanged?: () => void;
}

const clock = (value: string | null): string => (value ? String(value).slice(0, 5) : '');
/** `2026-08-12` → `12/08` (the vacation range in conflict messages). */
const dayMonth = (iso?: string | null): string => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '—');

/**
 * Day provenance: detected alternatives, explicit resolution for days awaiting review and a compact change trail
 * (newest first, only what each change did). The day's current shifts are listed by the surrounding modal.
 */
export function DayProvenancePanel({ employeeId, date, canReconcile, canOverrideProtectedAbsence = false, onChanged }: DayProvenancePanelProps) {
  const { t, locale } = useI18n();
  const [history, setHistory] = useState<RemoteDayHistory | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [keepIds, setKeepIds] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [reconcileError, setReconcileError] = useState(false);
  const [overrideForbidden, setOverrideForbidden] = useState(false);
  const [dayChanged, setDayChanged] = useState(false);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      setHistory(await loadDayHistory(employeeId, date));
      setStatus('ready');
    } catch {
      setStatus('error');
    }
  }, [employeeId, date]);

  useEffect(() => { void load(); }, [load]);

  if (status === 'loading') return <p className="day-history__empty" role="status">{t('dayHistory.loading')}</p>;
  if (status === 'error' || !history) return <p className="day-history__empty" role="alert">{t('dayHistory.error')}</p>;

  const { provenance } = history;
  // Newest first: the latest change is what the user wants to see; the stored trail itself is never rewritten.
  const changes = [...history.changes].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  // Short timestamp (dd/mm hh:mm); the full one stays available as a tooltip.
  const dateLocale = locale === 'en' ? 'en-GB' : 'es-ES';
  const formatWhen = (iso: string) => new Date(iso).toLocaleString(dateLocale, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const formatWhenFull = (iso: string) => new Date(iso).toLocaleString(dateLocale);
  const describe = (list: Array<{ shiftType: string; startTime: string | null; endTime: string | null }>) =>
    list.map((r) => `${r.shiftType}${r.startTime && r.endTime ? ` ${clock(r.startTime)}–${clock(r.endTime)}` : ''}`).join(' + ');
  /** Only what the change did: "A → B" when rows were swapped, "+ B" when added, "− A" when removed. */
  const describeDelta = (before: Parameters<typeof describe>[0], after: Parameters<typeof describe>[0]) => {
    const { removed, added } = dayChangeDelta(before, after);
    if (removed.length > 0 && added.length > 0) return `${describe(removed)} → ${describe(added)}`;
    if (added.length > 0) return `+ ${describe(added)}`;
    if (removed.length > 0) return `− ${describe(removed)}`;
    return '';
  };

  const submitReconcile = async (ids: string[] = keepIds) => {
    setSaving(true);
    setReconcileError(false);
    setOverrideForbidden(false);
    setDayChanged(false);
    try {
      await reconcileCalendarDayRemote({ employeeId, date, keepShiftIds: ids, reason, expectedDayToken: history.dayToken });
      setKeepIds([]);
      setReason('');
      await load();
      onChanged?.();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PROTECTED_ABSENCE_OVERRIDE_FORBIDDEN') setOverrideForbidden(true);
      else if (error instanceof ApiError && error.code === 'DAY_CHANGED') {
        // The day moved under the decision: drop it, reload the fresh state and let the user decide again.
        setDayChanged(true);
        setKeepIds([]);
        await load();
      } else setReconcileError(true);
    } finally {
      setSaving(false);
    }
  };

  const VISIBLE_CHANGES = 3;
  // Semantically unique choices: the same shift state is never offered twice, whatever internal row it comes from.
  const keepOptions = uniqueKeepOptions(provenance.current ?? provenance.effective, provenance.proposed ?? history.rows.filter((row) => row.effectiveState === 'REQUIRES_REVIEW'));
  const lineOf = (row: { shiftType?: string | null; startTime?: string | null; endTime?: string | null }) => `${row.shiftType || '—'}${row.startTime && row.endTime ? ` ${clock(row.startTime)}–${clock(row.endTime)}` : ''}`;
  const reasonText = (reason: string | null | undefined) => {
    const { kind, text } = classifyReason(reason);
    return kind === 'matchesCalendar' ? t('dayHistory.reasonMatchesCalendar') : kind === 'automatic' ? t('dayHistory.reasonAutomatic') : text;
  };
  const renderChange = (source: (typeof changes)[number]) => {
    const change = { ...source, before: normalizeChangeRows(source.before), after: normalizeChangeRows(source.after) };
    const rowsHaveData = [...change.before, ...change.after].every((row) => row.shiftType !== '');
    // History is not the same as a change: before === after (ignoring ids / provenance) is a technical event only.
    const visibleChange = rowsHaveData ? hasSemanticDayChange(change.before, change.after) : true;
    if (!visibleChange && change.actorRole === 'SYSTEM') {
      const { kind } = classifyReason(change.reason);
      return (
        <li key={change.id} data-testid={`day-history-change-${change.id}`} data-semantic-change="false">
          <div className="day-history__change-head">
            <strong>{t('dayHistory.automaticCheck')}</strong>
            <time dateTime={change.createdAt} title={formatWhenFull(change.createdAt)}>{formatWhen(change.createdAt)}</time>
          </div>
          <div className="day-history__change-reason">{t('dayHistory.noChange')} · {kind === 'text' ? reasonText(change.reason) : t('dayHistory.reasonMatchesCalendar')}</div>
        </li>
      );
    }
    // The delta is computed directly: the shared semantic check reported "no change" for a plain added shift.
    const delta = rowsHaveData ? describeDelta(change.before, change.after) : '';
    const actor = change.actorRole === 'SYSTEM' ? t('dayHistory.systemActor') : (change.actorName ?? '—');
    const readableReason = change.reason ? reasonText(change.reason) : '';
    // Who + why on one muted line; the role stays available as a tooltip.
    const meta = [actor, change.selfChange ? t('dayHistory.selfChange') : '', readableReason ? `${t('dayHistory.reason')}: ${readableReason}` : '']
      .filter(Boolean).join(' · ');
    return (
      <li key={change.id} data-testid={`day-history-change-${change.id}`} data-semantic-change={visibleChange || delta ? 'true' : 'false'}>
        <div className="day-history__change-head">
          <strong>{t(`dayHistory.changeTypes.${change.changeType}`)}</strong>
          <time dateTime={change.createdAt} title={formatWhenFull(change.createdAt)}>{formatWhen(change.createdAt)}</time>
        </div>
        {delta && <div className="day-history__change-diff">{delta}</div>}
        <div
          className="day-history__change-who"
          title={change.actorRole === 'SYSTEM' ? meta : `${t('dayHistory.byActor', { name: actor, role: change.actorRole })}${readableReason ? ` · ${readableReason}` : ''}`}
        >
          {meta}
        </div>
      </li>
    );
  };

  const absence = history.protectedAbsence ?? null;
  const replaced = history.replacedAbsence ?? null;
  const inConflict = Boolean(absence) && provenance.requiresReview;
  const range = { start: dayMonth(absence?.startDate), end: dayMonth(absence?.endDate) };
  const proposalIds = (provenance.proposed ?? history.rows.filter((row) => row.effectiveState === 'REQUIRES_REVIEW'))
    .map((row) => row.id).filter((id): id is string => Boolean(id));

  return (
    <section className="day-history" aria-label={t('dayHistory.title')} data-testid="day-history">
      {absence && (
        <p className="day-history__origin" data-testid="day-history-origin">
          <Lock size={14} aria-hidden="true" />
          <strong>{t('dayHistory.protectedBadge')}</strong> · {t('dayHistory.originTimeOff', range)}
        </p>
      )}
      {replaced && (
        <p className="day-history__origin day-history__origin--replaced" role="status" data-testid="day-history-absence-replaced">
          {t('dayHistory.absenceReplaced', { start: dayMonth(replaced.startDate), end: dayMonth(replaced.endDate) })}
        </p>
      )}
      {inConflict && (
        <div className="day-history__conflict" role="alert" data-testid="day-history-conflict">
          <p className="day-history__conflict-title">
            <AlertTriangle size={16} aria-hidden="true" />
            <strong>{t('dayHistory.vacationConflict.title', range)}</strong>
          </p>
          <p>{t('dayHistory.vacationConflict.what')}</p>
          <p>{t('dayHistory.vacationConflict.written')}</p>
          <p>{t('dayHistory.vacationConflict.notWritten')}</p>
          <p>{t('dayHistory.vacationConflict.why')}</p>
          <p><strong>{t('dayHistory.vacationConflict.action')}</strong></p>
          {canReconcile ? (
            <>
              <label className="day-history__reason">
                <span>{t('dayHistory.reconcileReason')}</span>
                <textarea value={reason} maxLength={2000} rows={2} onChange={(event) => setReason(event.target.value)} data-testid="day-history-conflict-reason" />
              </label>
              <div className="day-history__conflict-actions">
                <button
                  type="button" className="eff-button eff-button--primary" disabled={saving || !absence?.shiftId}
                  onClick={() => void submitReconcile(absence?.shiftId ? [absence.shiftId] : [])} data-testid="day-history-keep-current"
                >
                  {t('dayHistory.vacationConflict.keepCurrent')}
                </button>
                <button
                  type="button" className="eff-button" disabled={saving || !canOverrideProtectedAbsence || proposalIds.length === 0}
                  aria-describedby={canOverrideProtectedAbsence ? undefined : 'day-history-use-proposal-note'}
                  onClick={() => void submitReconcile(proposalIds)} data-testid="day-history-use-proposal"
                >
                  {t('dayHistory.vacationConflict.useProposal')}
                </button>
              </div>
              {!canOverrideProtectedAbsence && (
                <p id="day-history-use-proposal-note" className="day-history__conflict-note" data-testid="day-history-use-proposal-note">
                  {t('dayHistory.vacationConflict.useProposalForbidden')}
                </p>
              )}
            </>
          ) : (
            <p className="day-history__conflict-note">{t('dayHistory.vacationConflict.useProposalForbidden')}</p>
          )}
          {overrideForbidden && (
            <div className="day-history__conflict-error" role="alert" data-testid="day-history-override-forbidden">
              <strong>{t('dayHistory.vacationConflict.forbiddenTitle')}</strong>
              <p>{t('dayHistory.vacationConflict.forbiddenWhy')}</p>
              <p>{t('dayHistory.vacationConflict.forbiddenKept')}</p>
              <p>{t('dayHistory.vacationConflict.forbiddenAction')}</p>
            </div>
          )}
          {dayChanged && <p role="alert" data-testid="day-changed">{t('dayHistory.dayChanged')}</p>}
          {reconcileError && <p role="alert">{t('dayHistory.reconcileError')}</p>}
        </div>
      )}
      {provenance.requiresReview && !inConflict && (
        <div className="day-history__pending" role="status" data-testid="day-history-pending">
          <div className="day-history__pending-head">
            <strong>{t('dayHistory.pendingTitle')}</strong>
            <p>{provenance.countedProvisionally ? t('dayHistory.pendingBodyCounted') : t('dayHistory.pendingBody')}</p>
            <p className="day-history__pending-note" data-testid="day-history-pending-note">{t('dayHistory.pendingNote')}</p>
          </div>
          {canReconcile && (
            <>
              <span id="day-history-keep-label" className="day-history__group-label">{t('dayHistory.keepLabel')}</span>
              <div className="day-history__options" role="group" aria-labelledby="day-history-keep-label">
                {keepOptions.map((row) => (
                  <label key={row.id} className={`day-history__keep${keepIds.includes(row.id as string) ? ' is-selected' : ''}`}>
                    <input
                      type="checkbox"
                      aria-label={t('dayHistory.keepOptionAria', { line: lineOf(row) })}
                      checked={keepIds.includes(row.id as string)}
                      onChange={(event) => setKeepIds((ids) => (event.target.checked ? [...ids, row.id as string] : ids.filter((id) => id !== row.id)))}
                    />
                    <span>{lineOf(row)}</span>
                  </label>
                ))}
              </div>
              <label className="day-history__reason">
                <span>{t('dayHistory.reconcileReason')}</span>
                <textarea value={reason} maxLength={2000} rows={2} onChange={(event) => setReason(event.target.value)} />
              </label>
              {dayChanged && <p role="alert" data-testid="day-changed">{t('dayHistory.dayChanged')}</p>}
              {reconcileError && <p role="alert">{t('dayHistory.reconcileError')}</p>}
              <button type="button" className="eff-button eff-button--primary day-history__cta" disabled={saving} onClick={() => void submitReconcile()}>
                {saving ? t('dayHistory.reconciling') : t('dayHistory.reconcile')}
              </button>
            </>
          )}
        </div>
      )}

      {/* The current shifts are already listed by the modal and replaced rows appear in their change: no repeated cards. */}
      <div className="day-history__trail">
        <h4>{t('dayHistory.changes')}</h4>
        {changes.length === 0 ? (
          <p className="day-history__empty">{t('dayHistory.noChanges')}</p>
        ) : (
          <>
            <ol className="day-history__changes">{changes.slice(0, VISIBLE_CHANGES).map(renderChange)}</ol>
            {changes.length > VISIBLE_CHANGES && (
              <details className="day-history__more">
                <summary>{t('dayHistory.showMore', { count: changes.length - VISIBLE_CHANGES })}</summary>
                <ol className="day-history__changes">{changes.slice(VISIBLE_CHANGES).map(renderChange)}</ol>
              </details>
            )}
          </>
        )}
      </div>
      {provenance.legacyDutyRows.length > 0 && <p className="day-history__note">{t('dayHistory.dutyRole')}</p>}
    </section>
  );
}
