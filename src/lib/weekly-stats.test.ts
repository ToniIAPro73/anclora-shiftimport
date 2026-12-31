import { describe, expect, it } from 'vitest';
import { setupLocalStorageMock } from '../test-utils/local-storage';
import { computeEffectiveStats } from './effective-calendar.js';
import type { Shift } from './types';
import { computeMonthlyWeeklyBreakdown, getMonthWeeks } from './weekly-stats';

setupLocalStorageMock();

const makeShift = (overrides: Partial<Shift> & Pick<Shift, 'date'>): Shift => ({
  id: crypto.randomUUID(),
  startTime: '08:00',
  endTime: '16:00',
  location: 'Regular',
  shiftType: 'Regular',
  origin: 'IMP',
  ...overrides,
});

describe('getMonthWeeks', () => {
  it('splits February 2027 (non-leap, starts Monday) into exactly 4 complete weeks', () => {
    const weeks = getMonthWeeks(2027, 1);
    expect(weeks).toHaveLength(4);
    expect(weeks.map((w) => [w.startDate, w.endDate, w.isPartial])).toEqual([
      ['2027-02-01', '2027-02-07', false],
      ['2027-02-08', '2027-02-14', false],
      ['2027-02-15', '2027-02-21', false],
      ['2027-02-22', '2027-02-28', false],
    ]);
  });

  it('handles leap year February 2024 (29 days) with a partial trailing week', () => {
    const weeks = getMonthWeeks(2024, 1);
    expect(weeks).toHaveLength(5);
    expect(weeks[0]).toMatchObject({ startDate: '2024-02-01', endDate: '2024-02-04', isPartial: true });
    expect(weeks[4]).toMatchObject({ startDate: '2024-02-26', endDate: '2024-02-29', isPartial: true });
    expect(weeks.reduce((sum, w) => sum + w.dates.length, 0)).toBe(29);
  });

  it('clips January 2027 weeks strictly to the month (no December 2026 or February 2027 days)', () => {
    const weeks = getMonthWeeks(2027, 0);
    expect(weeks).toHaveLength(5);
    expect(weeks[0]).toMatchObject({ weekNumber: 1, startDate: '2027-01-01', endDate: '2027-01-03', isPartial: true });
    expect(weeks[1]).toMatchObject({ weekNumber: 2, startDate: '2027-01-04', endDate: '2027-01-10', isPartial: false });
    expect(weeks[4]).toMatchObject({ weekNumber: 5, startDate: '2027-01-25', endDate: '2027-01-31', isPartial: false });
    expect(weeks.reduce((sum, w) => sum + w.dates.length, 0)).toBe(31);
  });
});

describe('computeMonthlyWeeklyBreakdown', () => {
  it('sums across weeks to match monthly effective total, handles overnight shifts, Extras, DL/AJ, and ignores adjacent months', () => {
    const shifts: Shift[] = [
      // Adjacent month rows must never leak into January 2027.
      makeShift({ date: '2026-12-31', startTime: '08:00', endTime: '16:00' }),
      makeShift({ date: '2027-02-01', startTime: '08:00', endTime: '16:00' }),
      // Week 1 (1–3 Jan, partial)
      makeShift({ date: '2027-01-01', startTime: '22:00', endTime: '06:00' }), // 8h overnight
      makeShift({ date: '2027-01-02', startTime: '', endTime: '', shiftType: 'DL', location: 'DL' }), // 0h
      makeShift({ date: '2027-01-03', startTime: '', endTime: '', shiftType: 'AJ', location: 'AJ' }), // 0h
      // Week 2 (4–10 Jan)
      makeShift({ date: '2027-01-04', startTime: '08:00', endTime: '16:00', shiftType: 'Regular', location: 'Regular' }), // 8h
      makeShift({ date: '2027-01-05', startTime: '16:00', endTime: '20:30', shiftType: 'Extras', location: 'Extras' }), // 4h 30m
      makeShift({ date: '2027-01-06', startTime: '', endTime: '', shiftType: 'Libre', location: 'Libre' }), // 0h
    ];

    const breakdown = computeMonthlyWeeklyBreakdown(shifts, 2027, 0, '2027-01-15');
    const monthly = computeEffectiveStats(shifts, { from: '2027-01-01', to: '2027-01-31', today: '2027-01-15' });

    expect(breakdown.hasData).toBe(true);
    // Weekly/monthly totals exclude Extras while keeping them visible in byType.
    expect(breakdown.totalMinutes).toBe(monthly.total.regularMinutes);
    expect(breakdown.weeks.reduce((sum, w) => sum + w.totalMinutes, 0)).toBe(monthly.total.regularMinutes);
    expect(breakdown.weeks[0].totalMinutes).toBe(480);
    expect(breakdown.weeks[0].byType).toEqual([{ type: 'Regular', minutes: 480 }]);
    expect(breakdown.weeks[1].totalMinutes).toBe(480);
    expect(breakdown.weeks[1].byType).toEqual([
      { type: 'Regular', minutes: 480 },
      { type: 'Extras', minutes: 270 },
    ]);
    expect(breakdown.weeks[2].totalMinutes).toBe(0);
    expect(breakdown.weeks[2].byType).toEqual([]);
  });

  it('returns empty state metadata when there are no shifts in the month', () => {
    const breakdown = computeMonthlyWeeklyBreakdown([], 2027, 0, '2027-01-15');
    expect(breakdown.hasData).toBe(false);
    expect(breakdown.totalMinutes).toBe(0);
    expect(breakdown.weeks).toHaveLength(5);
  });
});
