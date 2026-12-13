import { describe, expect, it } from 'vitest';
import { expandRiuDays } from './riu-image';

const day = (date: string, guard = false, holiday = false) => ({ date: new Date(date), guard, holiday });

describe('RIU image shifts', () => {
  it('uses the same guard week across months and records the break between both segments as Comida', () => {
    const shifts = expandRiuDays([
      day('2026-12-28'), day('2026-12-29', true), day('2026-12-30'),
      day('2026-12-31', false, true), day('2027-01-01'), day('2027-01-02'),
      day('2027-01-04'), day('2027-01-08'),
    ], 'png');
    const daily = (date: string, [s1, e1, s2, e2]: string[]) => [
      [date, s1, e1, 'Regular'], [date, e1, s2, 'Comida'], [date, s2, e2, 'Regular'],
    ];
    expect(shifts.map(({ date, startTime, endTime, shiftType }) => [date, startTime, endTime, shiftType])).toEqual([
      ...daily('2026-12-28', ['08:00', '14:30', '15:00', '16:30']),
      ...daily('2026-12-29', ['09:30', '13:30', '14:00', '18:00']),
      ...daily('2026-12-30', ['08:00', '14:30', '15:00', '16:30']),
      ...daily('2027-01-01', ['08:00', '14:30', '15:00', '16:30']),
      ...daily('2027-01-04', ['08:00', '14:30', '15:00', '17:00']),
      ...daily('2027-01-08', ['08:00', '13:30', '14:00', '14:30']),
    ]);
    expect(shifts.every(({ sourceFormat, isValid }) => sourceFormat === 'png' && isValid)).toBe(true);
  });
});
