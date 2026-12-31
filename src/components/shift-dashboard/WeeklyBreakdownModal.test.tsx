// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../lib/i18n-react';
import type { Shift } from '../../lib/types';
import { StatisticsModal } from './StatisticsModal';

const SAMPLE_SHIFTS: Shift[] = [
  { id: 's1', date: '2027-01-02', startTime: '08:00', endTime: '16:00', location: 'Regular', shiftType: 'Regular', origin: 'IMP' },
  { id: 's2', date: '2027-01-03', startTime: '', endTime: '', location: 'Libre', shiftType: 'DL', origin: 'IMP' },
  { id: 's3', date: '2027-01-04', startTime: '08:00', endTime: '16:00', location: 'Regular', shiftType: 'Regular', origin: 'IMP' },
  { id: 's4', date: '2027-01-05', startTime: '16:00', endTime: '20:00', location: 'Extras', shiftType: 'Extras', origin: 'IMP' },
];

describe('WeeklyBreakdownModal via StatisticsModal', () => {
  beforeEach(() => {
    localStorage.setItem('anclora_shiftimport_locale', 'es');
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('opens from Month tab, displays weekly breakdown with partial badge and closes back to StatisticsModal', () => {
    render(
      <I18nProvider>
        <StatisticsModal
          isOpen
          onClose={() => {}}
          employeeId={null}
          year={2027}
          month={0}
          monthLabel="Enero 2027"
          today="2027-01-15"
          target={null}
          canConfigureTarget={false}
          showContract={false}
          localMonthShifts={SAMPLE_SHIFTS}
          localYearShifts={SAMPLE_SHIFTS}
        />
      </I18nProvider>,
    );

    const trigger = screen.getByTestId('stats-weekly-detail-btn');
    expect(trigger).toHaveTextContent('Detalle por semana');
    fireEvent.click(trigger);

    expect(screen.getByTestId('weekly-breakdown-modal')).toBeInTheDocument();
    expect(screen.getByTestId('weekly-stats-month')).toHaveTextContent('Enero 2027');
    expect(screen.getByTestId('weekly-stats-partial-1')).toHaveTextContent('Parcial');
    expect(screen.getByTestId('weekly-stats-total-1')).toHaveTextContent('8 h');
    expect(screen.getByTestId('weekly-stats-total-2')).toHaveTextContent('12 h');
    expect(screen.getByTestId('weekly-stats-month-total')).toHaveTextContent('20 h');

    // Escape closes only the weekly breakdown modal, preserving StatisticsModal.
    fireEvent.keyDown(screen.getByTestId('weekly-breakdown-modal'), { key: 'Escape' });
    expect(screen.queryByTestId('weekly-breakdown-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('statistics-modal')).toBeInTheDocument();
  });
});
