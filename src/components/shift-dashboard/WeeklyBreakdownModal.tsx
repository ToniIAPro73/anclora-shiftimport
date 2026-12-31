import { useMemo } from 'react';
import { CalendarRange } from 'lucide-react';
import type { Shift } from '../../lib/types';
import { computeMonthlyWeeklyBreakdown } from '../../lib/weekly-stats';
import { translateShiftTypeLabel } from '../../lib/i18n';
import { useI18n } from '../../lib/use-i18n';
import { ModalShell } from '../ui/ModalShell';
import { formatDuration } from './format-duration';
import { shiftAccentStyle } from './stats-accents';
import './CalendarModals.css';

interface WeeklyBreakdownModalProps {
  isOpen: boolean;
  onClose: () => void;
  shifts: Shift[];
  year: number;
  /** 0-based month, as used by the calendar. */
  month: number;
  monthLabel: string;
  today: string;
  includedShiftTypes?: string[];
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

function formatWeekDateRange(startDate: string, endDate: string, locale: string): string {
  const startDay = Number(startDate.slice(8, 10));
  const endDay = Number(endDate.slice(8, 10));
  const [year, month] = startDate.split('-').map(Number);
  const monthFormatter = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'es-ES', {
    month: 'short',
    timeZone: 'UTC',
  });
  const shortMonth = monthFormatter.format(new Date(Date.UTC(year, month - 1, 1))).replace(/\.$/, '');
  if (startDay === endDay) {
    return `${startDay} ${shortMonth}`;
  }
  return `${startDay}–${endDay} ${shortMonth}`;
}

export function WeeklyBreakdownModal({
  isOpen,
  onClose,
  shifts,
  year,
  month,
  monthLabel,
  today,
  includedShiftTypes,
  loading = false,
  error = null,
  onRetry,
}: WeeklyBreakdownModalProps) {
  const { t, locale } = useI18n();

  const breakdown = useMemo(
    () => (isOpen ? computeMonthlyWeeklyBreakdown(shifts, year, month, today, includedShiftTypes) : null),
    [isOpen, shifts, year, month, today, includedShiftTypes],
  );

  const hours = (minutes: number) => formatDuration(minutes, t, locale);
  const formatTypeLabel = (type: string) => (
    type === 'LEGACY_UNCLASSIFIED_WORK'
      ? t('statsModal.weeklyUnclassified')
      : translateShiftTypeLabel(type, locale, type)
  );

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title={t('statsModal.weeklyTitle')}
      maxWidth="680px"
      width="100%"
      className="weekly-stats-modal"
      fitViewport
      closeAriaLabel={t('common.close')}
      closeTestId="weekly-stats-close"
      footer={(
        <div className="weekly-stats__footer">
          <button
            type="button"
            className="eff-button eff-button--ghost"
            onClick={onClose}
            data-testid="weekly-stats-back"
          >
            {t('statsModal.weeklyBack')}
          </button>
        </div>
      )}
    >
      <div className="weekly-stats" data-testid="weekly-breakdown-modal">
        <div className="weekly-stats__header">
          <span className="weekly-stats__month" data-testid="weekly-stats-month">{monthLabel}</span>
          {breakdown && breakdown.hasData && (
            <span className="weekly-stats__month-total" data-testid="weekly-stats-month-total">
              {t('statsModal.weeklyMonthTotal', { total: hours(breakdown.totalMinutes) })}
            </span>
          )}
        </div>
        {breakdown && breakdown.byType.some((entry) => entry.type.toLowerCase() === 'extras') && (
          <p className="weekly-stats__note" role="note">{t('statsModal.weeklyNote')}</p>
        )}

        {loading && !breakdown?.hasData && (
          <p role="status" className="eff-contract__empty">{t('statsModal.loading')}</p>
        )}

        {error && (
          <div role="alert" className="eff-contract__empty">
            <p>{error}</p>
            {onRetry && (
              <button type="button" className="eff-button" onClick={onRetry}>
                {t('statsModal.retry')}
              </button>
            )}
          </div>
        )}

        {!loading && !error && breakdown && !breakdown.hasData && (
          <div className="stats-empty" data-testid="weekly-stats-empty">
            <CalendarRange size={28} aria-hidden="true" />
            <strong>{t('statsModal.noData')}</strong>
            <span>{monthLabel}</span>
          </div>
        )}

        {!error && breakdown && breakdown.hasData && (
          <ul className="weekly-stats__list" aria-label={t('statsModal.weeklyTitle')}>
            {breakdown.weeks.map((week) => (
              <li
                key={`${week.startDate}-${week.endDate}`}
                className="weekly-stats__card"
                data-testid={`weekly-stats-week-${week.weekNumber}`}
              >
                <div className="weekly-stats__card-head">
                  <div className="weekly-stats__title-group">
                    <strong className="weekly-stats__week-label">
                      {t('statsModal.weeklyRangeLabel', {
                        week: week.weekNumber,
                        range: formatWeekDateRange(week.startDate, week.endDate, locale),
                      })}
                    </strong>
                    {week.isPartial && (
                      <span className="weekly-stats__partial-badge" data-testid={`weekly-stats-partial-${week.weekNumber}`}>
                        {t('statsModal.weeklyPartial')}
                      </span>
                    )}
                  </div>
                  <strong className="weekly-stats__week-total" data-testid={`weekly-stats-total-${week.weekNumber}`}>
                    {hours(week.totalMinutes)}
                  </strong>
                </div>

                {week.byType.length > 0 ? (
                  <dl className="weekly-stats__types">
                    {week.byType.map(({ type, minutes }) => (
                      <div key={type} className="weekly-stats__type-row" style={shiftAccentStyle(type)}>
                        <dt className="weekly-stats__type-name">
                          <span className="weekly-stats__dot" aria-hidden="true" />
                          <span>{formatTypeLabel(type)}</span>
                        </dt>
                        <dd className="weekly-stats__type-value">{hours(minutes)}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="weekly-stats__zero">{t('statsModal.weeklyZeroHours')}</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </ModalShell>
  );
}
