import { useId, useState, useEffect, useRef } from 'react';
import { Shift } from '../../lib/types';
import { getShiftType, normalizeShiftTypeLabel, preserveShiftTimesOnTypeChange } from '../../lib/shifts';
import { getShiftTypes, getShiftTypeSemantics } from '../../lib/shift-types';
import { translateShiftTypeLabel } from '../../lib/i18n';
import { useI18n } from '../../lib/use-i18n';
import { Trash2, Save, CheckCircle2 } from 'lucide-react';
import { SearchableSelect } from '../ui/SearchableSelect';
import { getOperationalDate } from '../../lib/operational-date';
import { ModalShell } from '../ui/ModalShell';
import { acknowledgeRemoteShift } from '../../lib/remote';
import type { Role } from '../../lib/session';
import { useMediaQuery } from '../../lib/use-media-query';
import { ShiftTimePicker } from './ShiftTimePicker';

const is24HourTime = (value: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

interface ShiftModalProps {
  isOpen: boolean;
  editingShift: Shift | null;
  defaultDate?: string | null;
  onClose: () => void;
  onSave: (shift: Shift) => void;
  onDelete?: (id: string) => void;
  /** A save is in flight: form inert, close blocked, confirm button shows the
   * working state — mirrors the import-confirm contract (cursor wait,
   * "Procesando…", no interaction until the operation settles). */
  isSaving?: boolean;
  /** Manual shift entry is a historical-only operation in P5.2. */
  maxDate?: string | null;
  sessionRole?: Role | null;
  currentEmployeeId?: string | null;
  onAcknowledged?: (shiftId: string, acknowledgedAt: string | null) => void;
  /** Validation/save error to show INSIDE the modal (the page banner sits behind the overlay while it is open). */
  feedback?: string | null;
}

export const ShiftModal = ({
  isOpen,
  editingShift,
  defaultDate = null,
  onClose,
  onSave,
  onDelete,
  isSaving = false,
  maxDate = null,
  sessionRole = null,
  currentEmployeeId = null,
  onAcknowledged,
  feedback = null,
}: ShiftModalProps) => {
  const { locale, t } = useI18n();
  const useMobileTimeEntry = useMediaQuery('(pointer: coarse)');
  const fieldId = useId();
  const shiftTypeOptions = getShiftTypes().map((type) => ({ value: type.label, label: translateShiftTypeLabel(type.id, locale, type.label) }));
  const [formData, setFormData] = useState<Shift>({
    id: '',
    date: maxDate ?? new Date().toISOString().split('T')[0],
    startTime: '08:00',
    endTime: '14:00',
    location: 'Regular',
    origin: 'MAN',
  });

  const isSelfEmployee = sessionRole === 'EMPLOYEE' && Boolean(currentEmployeeId) && (
    !editingShift?.employeeId || editingShift.employeeId === currentEmployeeId
  );
  const isPublishedShift = Boolean(editingShift && editingShift.origin === 'IMP');
  const isAcknowledgementView = isSelfEmployee && isPublishedShift;

  const [ackStatus, setAckStatus] = useState<'PENDING' | 'ACKNOWLEDGED'>('PENDING');
  const [ackAction, setAckAction] = useState<'idle' | 'saving' | 'success' | 'error'>('idle');
  const [timeValidationError, setTimeValidationError] = useState(false);
  const lastTimedHoursRef = useRef<{ startTime: string; endTime: string }>({ startTime: '08:00', endTime: '15:00' });

  useEffect(() => {
    setTimeValidationError(false);
    if (editingShift) {
      const resolvedType = getShiftType(editingShift);
      const isEditingAllDay = getShiftTypeSemantics(resolvedType).allDay;
      lastTimedHoursRef.current = {
        startTime: isEditingAllDay ? '08:00' : (editingShift.startTime || '08:00'),
        endTime: isEditingAllDay ? '15:00' : (editingShift.endTime || '15:00'),
      };
      setFormData({
        ...editingShift,
        location: resolvedType,
        startTime: isEditingAllDay ? '' : editingShift.startTime,
        endTime: isEditingAllDay ? '' : editingShift.endTime,
      });
      setAckStatus(editingShift.acknowledgementStatus ?? 'PENDING');
      setAckAction('idle');
    } else {
      lastTimedHoursRef.current = { startTime: '08:00', endTime: '15:00' };
      setFormData({
        id: crypto.randomUUID(),
        date: defaultDate ?? maxDate ?? getOperationalDate(),
        startTime: '08:00',
        endTime: '15:00',
        location: 'Regular',
        origin: 'MAN',
      });
      setAckStatus('PENDING');
      setAckAction('idle');
    }
  }, [defaultDate, editingShift, isOpen, maxDate]);

  if (!isOpen) return null;

  const handleAcknowledge = async () => {
    if (!editingShift || ackStatus === 'ACKNOWLEDGED' || ackAction === 'saving') {
      return;
    }
    setAckAction('saving');
    try {
      const res = await acknowledgeRemoteShift(editingShift.id);
      setAckStatus(res.status);
      setAckAction('success');
      onAcknowledged?.(editingShift.id, res.acknowledgedAt);
    } catch (err) {
      console.error('Failed to acknowledge shift', err);
      setAckAction('error');
    }
  };

  if (isAcknowledgementView && editingShift) {
    return (
      <ModalShell
        isOpen={isOpen}
        onClose={onClose}
        title={t('employeeDetail.title')}
        closeAriaLabel={t('common.close')}
        maxWidth="520px"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-lg)' }} data-testid="shift-detail-view">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
            <span className="employee-shift-detail__status-pill">
              <CheckCircle2 size={14} aria-hidden="true" />
              {t('employeeDetail.published')}
            </span>
            <span
              className={`employee-shift-detail__ack-pill${ackStatus === 'ACKNOWLEDGED' ? ' is-acknowledged' : ''}`}
              data-testid="ack-status-pill"
            >
              <CheckCircle2 size={14} aria-hidden="true" />
              {ackStatus === 'ACKNOWLEDGED'
                ? t('employeeDetail.acknowledged')
                : t('employeeDetail.acknowledgementPending')}
            </span>
          </div>

          <div style={{ background: 'var(--panel-muted-bg)', padding: '16px', borderRadius: '12px', border: '1px solid var(--border-soft)', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <span style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                {t('employeeDetail.date')}
              </span>
              <p style={{ margin: '4px 0 0 0', fontWeight: 700, fontSize: '1.05rem', color: 'var(--text-primary)' }}>
                {editingShift.date}
              </p>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div>
                <span style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                  {t('employeeDetail.hours')}
                </span>
                <p style={{ margin: '4px 0 0 0', fontWeight: 600, color: 'var(--text-primary)' }}>
                  {editingShift.startTime && editingShift.endTime ? `${editingShift.startTime} – ${editingShift.endTime}` : '—'}
                </p>
              </div>
              <div>
                <span style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                  {t('employeeDetail.location')}
                </span>
                <p style={{ margin: '4px 0 0 0', fontWeight: 600, color: 'var(--text-primary)' }}>
                  {editingShift.location || t('employeeDetail.noLocation')}
                </p>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {ackStatus === 'PENDING' ? (
              <button
                type="button"
                className="btn-gold"
                disabled={ackAction === 'saving'}
                aria-busy={ackAction === 'saving'}
                onClick={() => void handleAcknowledge()}
                data-testid="shift-acknowledge-button"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', width: '100%', padding: '12px 16px', cursor: ackAction === 'saving' ? 'wait' : 'pointer' }}
              >
                <CheckCircle2 size={18} aria-hidden="true" />
                <span>
                  {ackAction === 'saving'
                    ? t('employeeDetail.acknowledging')
                    : t('employeeDetail.acknowledge')}
                </span>
              </button>
            ) : (
              <p
                className="employee-shift-detail__acknowledgement-feedback"
                role="status"
                aria-live="polite"
                data-testid="ack-success-msg"
                style={{ textAlign: 'center', fontWeight: 600, color: 'var(--success, #10b981)', margin: '8px 0' }}
              >
                {t('employeeDetail.acknowledged')}
              </p>
            )}

            {ackAction === 'error' && (
              <div className="card card--error" role="alert" style={{ padding: '8px 12px' }} data-testid="ack-error-msg">
                <p style={{ color: 'var(--danger, #ef4444)', margin: 0, fontSize: '0.85rem' }}>
                  {t('employeeDetail.acknowledgementError')}
                </p>
              </div>
            )}
          </div>
        </div>
      </ModalShell>
    );
  }

  const isAllDayType = getShiftTypeSemantics(formData.location).allDay;

  const updateTime = (field: 'startTime' | 'endTime', value: string) => {
    const nextValue = value;
    lastTimedHoursRef.current = {
      ...lastTimedHoursRef.current,
      [field]: nextValue,
    };
    setFormData((current) => ({ ...current, [field]: nextValue }));
    if (is24HourTime(field === 'startTime' ? nextValue : formData.startTime)
      && is24HourTime(field === 'endTime' ? nextValue : formData.endTime)) {
      setTimeValidationError(false);
    }
  };

  const handleSave = () => {
    if (!isAllDayType
      && getShiftTypeSemantics(formData.location).timed
      && (!is24HourTime(formData.startTime) || !is24HourTime(formData.endTime))) {
      setTimeValidationError(true);
      return;
    }
    setTimeValidationError(false);
    // Whole-day types (Día libre, Vacaciones, Baja) never carry hours.
    onSave(isAllDayType ? { ...formData, startTime: '', endTime: '' } : formData);
  };

  const fieldLabelStyle = { display: 'block', fontSize: '0.75rem', fontWeight: '700', marginBottom: 'var(--space-xs)', textTransform: 'uppercase', color: 'var(--color-accent)' } as const;
  const hasPresetDate = Boolean(editingShift || defaultDate);

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={() => { if (!isSaving) onClose(); }}
      title={editingShift ? t('shiftModal.titleEdit') : t('shiftModal.titleNew')}
      closeAriaLabel={t('common.close')}
      maxWidth="520px"
      initialFocus={hasPresetDate ? undefined : "input[type='date']"}
      // Fixed header + one scroll region + footer actions: title, close, «Confirm» and «Delete» stay reachable on short phones and
      // with the keyboard open (the card never scrolls as a whole).
      workspace
      height="auto"
      footer={(
        <div className="shift-modal__actions">
          <button
            className="btn-gold shift-modal__confirm"
            disabled={isSaving}
            aria-busy={isSaving}
            style={{ cursor: isSaving ? 'wait' : undefined }}
            onClick={() => { if (!isSaving) handleSave(); }}
          >
            <Save size={18} aria-hidden="true" /> <span aria-live="polite">{isSaving ? t('shiftModal.working') : t('shiftModal.confirm')}</span>
          </button>
          {editingShift && onDelete && (
            <button
              className="shift-modal__delete"
              onClick={() => onDelete(formData.id)}
              disabled={isSaving}
              aria-label={t('common.delete')}
            >
              <Trash2 size={20} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    >
      <fieldset disabled={isSaving} className="shift-modal__body">
        <div className="shift-modal__fields">
          {feedback && <p className="shift-modal__feedback" role="alert" data-testid="shift-modal-feedback">{feedback}</p>}
          <div>
            <label htmlFor={`${fieldId}-date`} style={fieldLabelStyle}>
              {t('shiftModal.dateLabel')}
            </label>
            <input
              id={`${fieldId}-date`}
              type="date"
              className="modal-input"
              value={formData.date}
              max={maxDate ?? undefined}
              onChange={e => setFormData({...formData, date: e.target.value})}
            />
            {maxDate && <p className="modal-field-hint" role="note">{t('shiftModal.historicalOnly')}</p>}
          </div>

          {!isAllDayType && (
            <div className="shift-modal__times">
              <div>
                <label htmlFor={`${fieldId}-start`} style={fieldLabelStyle}>
                  {t('shiftModal.startLabel')}
                </label>
                {useMobileTimeEntry ? (
                  <ShiftTimePicker
                    id={`${fieldId}-start`}
                    label={t('shiftModal.startLabel')}
                    value={formData.startTime}
                    disabled={isSaving}
                    onChange={(value) => updateTime('startTime', value)}
                    labels={{
                      open: t('shiftModal.timePickerOpen'),
                      clock: t('shiftModal.timePickerClock'),
                      keyboard: t('shiftModal.timePickerKeyboard'),
                      hour: t('shiftModal.timePickerHour'),
                      minute: t('shiftModal.timePickerMinute'),
                      clear: t('shiftModal.timePickerClear'),
                      cancel: t('common.cancel'),
                      set: t('shiftModal.timePickerSet'),
                      invalid: t('shiftModal.timePickerInvalid'),
                    }}
                  />
                ) : (
                  <input
                    id={`${fieldId}-start`}
                    type="time"
                    className="modal-input"
                    value={formData.startTime}
                    onChange={e => updateTime('startTime', e.target.value)}
                  />
                )}
              </div>
              <div>
                <label htmlFor={`${fieldId}-end`} style={fieldLabelStyle}>
                  {t('shiftModal.endLabel')}
                </label>
                {useMobileTimeEntry ? (
                  <ShiftTimePicker
                    id={`${fieldId}-end`}
                    label={t('shiftModal.endLabel')}
                    value={formData.endTime}
                    disabled={isSaving}
                    onChange={(value) => updateTime('endTime', value)}
                    labels={{
                      open: t('shiftModal.timePickerOpen'),
                      clock: t('shiftModal.timePickerClock'),
                      keyboard: t('shiftModal.timePickerKeyboard'),
                      hour: t('shiftModal.timePickerHour'),
                      minute: t('shiftModal.timePickerMinute'),
                      clear: t('shiftModal.timePickerClear'),
                      cancel: t('common.cancel'),
                      set: t('shiftModal.timePickerSet'),
                      invalid: t('shiftModal.timePickerInvalid'),
                    }}
                  />
                ) : (
                  <input
                    id={`${fieldId}-end`}
                    type="time"
                    className="modal-input"
                    value={formData.endTime}
                    onChange={e => updateTime('endTime', e.target.value)}
                  />
                )}
              </div>
              {timeValidationError && (
                <p className="shift-modal__feedback" role="alert" data-testid="shift-modal-time-error">
                  {locale === 'es' ? 'Introduce ambas horas en formato 24 h (HH:MM).' : 'Enter both times in 24-hour format (HH:MM).'}
                </p>
              )}
            </div>
          )}

          <div>
            <label style={fieldLabelStyle}>
              {t('shiftModal.typeLabel')}
            </label>
            <SearchableSelect
              label=""
              value={formData.location}
              onChange={(typeId) => {
                const nextType = normalizeShiftTypeLabel(typeId) || typeId.trim() || 'Regular';
                const nextIsAllDay = getShiftTypeSemantics(nextType).allDay;
                if (!isAllDayType && nextIsAllDay) {
                  lastTimedHoursRef.current = {
                    startTime: formData.startTime || lastTimedHoursRef.current.startTime || '08:00',
                    endTime: formData.endTime || lastTimedHoursRef.current.endTime || '15:00',
                  };
                }
                const updated = preserveShiftTimesOnTypeChange(formData, nextType);
                if (nextIsAllDay) {
                  setTimeValidationError(false);
                }
                setFormData({
                  ...formData,
                  ...updated,
                  location: nextType,
                  startTime: nextIsAllDay ? '' : (isAllDayType ? lastTimedHoursRef.current.startTime : updated.startTime),
                  endTime: nextIsAllDay ? '' : (isAllDayType ? lastTimedHoursRef.current.endTime : updated.endTime),
                });
              }}
              searchPlaceholder={t('shiftModal.searchPlaceholder')}
              emptyMessage={t('shiftModal.noShiftTypes')}
              ariaLabel={t('shiftModal.typeLabel')}
              options={[
                { value: '', label: t('shiftModal.typeLabel'), searchText: '' },
                ...shiftTypeOptions.map((option) => ({
                  value: option.value,
                  label: option.label,
                  searchText: `${option.label}`.toLowerCase(),
                })),
              ]}
            />
          </div>
        </div>
      </fieldset>
    </ModalShell>
  );
};
