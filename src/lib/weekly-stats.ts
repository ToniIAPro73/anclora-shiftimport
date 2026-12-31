import type { Shift } from './types';
import { computeEffectiveStats, type StatsBucket } from './effective-calendar.js';
import { applyEmployeeStatisticsPolicy } from './employee-statistics.js';
import { getDaysInMonth } from './week';

export interface MonthWeekRange {
  /** 1-based week index within the selected month. */
  weekNumber: number;
  /** First ISO date of this week belonging to the month (YYYY-MM-DD). */
  startDate: string;
  /** Last ISO date of this week belonging to the month (YYYY-MM-DD). */
  endDate: string;
  /** All ISO dates of this week belonging to the month. */
  dates: string[];
  /** True when the week does not span a full Monday–Sunday inside the month. */
  isPartial: boolean;
}

export interface WeeklyTypeTotal {
  type: string;
  minutes: number;
}

export interface WeeklyBreakdownItem extends MonthWeekRange {
  bucket: StatsBucket;
  totalMinutes: number;
  byType: WeeklyTypeTotal[];
  hasData: boolean;
}

export interface MonthlyWeeklyBreakdown {
  year: number;
  month: number;
  weeks: WeeklyBreakdownItem[];
  totalMinutes: number;
  byType: WeeklyTypeTotal[];
  hasData: boolean;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

const toISO = (year: number, month: number, day: number): string =>
  `${year}-${pad2(month + 1)}-${pad2(day)}`;

/**
 * Splits a calendar month (0-based month) into Monday–Sunday weeks clipped
 * strictly to days belonging to that month. Days from adjacent months are
 * never included. Partial leading/trailing weeks are flagged with `isPartial`.
 */
export function getMonthWeeks(year: number, month: number): MonthWeekRange[] {
  const daysInMonth = getDaysInMonth(year, month);
  const weeks: MonthWeekRange[] = [];
  let currentDates: string[] = [];

  for (let day = 1; day <= daysInMonth; day += 1) {
    const iso = toISO(year, month, day);
    // Use UTC weekday so local timezone/DST transitions never shift the day.
    const weekday = new Date(Date.UTC(year, month, day)).getUTCDay(); // 0=Sun..6=Sat
    currentDates.push(iso);

    const isSunday = weekday === 0;
    const isLastDay = day === daysInMonth;
    if (isSunday || isLastDay) {
      weeks.push({
        weekNumber: weeks.length + 1,
        startDate: currentDates[0],
        endDate: currentDates[currentDates.length - 1],
        dates: currentDates,
        isPartial: currentDates.length < 7,
      });
      currentDates = [];
    }
  }

  return weeks;
}

const TYPE_SORT_ORDER = new Map<string, number>([
  ['Regular', 0],
  ['Extras', 1],
]);

function sortTypeTotals(map: Map<string, number>): WeeklyTypeTotal[] {
  return [...map.entries()]
    .filter(([, minutes]) => minutes > 0)
    .sort(([a], [b]) => {
      const orderA = TYPE_SORT_ORDER.get(a) ?? 100;
      const orderB = TYPE_SORT_ORDER.get(b) ?? 100;
      if (orderA !== orderB) return orderA - orderB;
      return a.localeCompare(b);
    })
    .map(([type, minutes]) => ({ type, minutes }));
}

function extractWorkedByType(bucket: StatsBucket): Map<string, number> {
  const map = new Map<string, number>();
  const rawByType = bucket.byType ?? {};
  for (const [type, minutes] of Object.entries(rawByType)) {
    if (typeof minutes === 'number' && minutes > 0) {
      map.set(type, (map.get(type) ?? 0) + minutes);
    }
  }
  // Defensive fallback if a caller provides a bucket without populated byType.
  if (map.size === 0 && bucket.effectiveMinutes > 0) {
    if (bucket.regularMinutes > 0) map.set('Regular', bucket.regularMinutes);
    if (bucket.extrasMinutes > 0) map.set('Extras', bucket.extrasMinutes);
    if (bucket.otherWorkMinutes > 0) map.set('Otros', bucket.otherWorkMinutes);
    if (bucket.unclassifiedWorkMinutes > 0) map.set('LEGACY_UNCLASSIFIED_WORK', bucket.unclassifiedWorkMinutes);
  }
  return map;
}

/**
 * Computes weekly worked-hour totals broken down by shift type for the given
 * month (0-based), reusing `computeEffectiveStats` and the active employee
 * statistics policy so the sum across weeks matches the monthly effective total
 * with zero rounding drift.
 */
export function computeMonthlyWeeklyBreakdown(
  shifts: Shift[],
  year: number,
  month: number,
  today: string,
  includedShiftTypes?: string[],
): MonthlyWeeklyBreakdown {
  const monthWeeks = getMonthWeeks(year, month);
  const totalByTypeMap = new Map<string, number>();
  let totalMinutes = 0;
  let anyData = false;

  const weeks: WeeklyBreakdownItem[] = monthWeeks.map((week) => {
    const rawStats = computeEffectiveStats(shifts, {
      from: week.startDate,
      to: week.endDate,
      today,
    });
    const bucket = applyEmployeeStatisticsPolicy(rawStats.total, includedShiftTypes);
    const byTypeMap = extractWorkedByType(rawStats.total);
    const byType = sortTypeTotals(byTypeMap);
    // Extras remain visible per week, but weekly/monthly totals exclude them
    // so they match the Regular monthly total exactly.
    const weekTotal = byType
      .filter((entry) => entry.type.toLowerCase() !== 'extras')
      .reduce((sum, entry) => sum + entry.minutes, 0);
    const hasData = rawStats.calendarRows > 0
      || weekTotal > 0
      || bucket.absenceMinutes > 0
      || bucket.freeDays > 0
      || bucket.vacationDays > 0
      || bucket.sickLeaveDays > 0;

    totalMinutes += weekTotal;
    if (hasData) anyData = true;
    for (const { type, minutes } of byType) {
      totalByTypeMap.set(type, (totalByTypeMap.get(type) ?? 0) + minutes);
    }

    return {
      ...week,
      bucket,
      totalMinutes: weekTotal,
      byType,
      hasData,
    };
  });

  return {
    year,
    month,
    weeks,
    totalMinutes,
    byType: sortTypeTotals(totalByTypeMap),
    hasData: anyData,
  };
}
