/**
 * Mindata-RIU working hours. Each working day has two work segments; the gap
 * between them is the Comida break. A guard day (marked X on the roster) uses
 * its own hours, and the rest of a guard week ends earlier.
 */
export const RIU_HOURS = {
  guard: ['09:30', '13:30', '14:00', '18:00'],
  guardWeek: ['08:00', '14:30', '15:00', '16:30'],
  friday: ['08:00', '13:30', '14:00', '14:30'],
  regular: ['08:00', '14:30', '15:00', '17:00'],
} as const;

export const RIU_ORGANIZATION_NAME = 'mindata-riu';

export const isRiuOrganization = (name: string | null | undefined): boolean =>
  String(name ?? '').trim().toLowerCase() === RIU_ORGANIZATION_NAME;

type TimedRow = { startTime?: string | null; endTime?: string | null };

/** A guard day is recognised by its unique hours: both guard work segments are present that day. */
export function isRiuGuardDay(rows: ReadonlyArray<TimedRow>): boolean {
  const [start1, end1, start2, end2] = RIU_HOURS.guard;
  const has = (start: string, end: string) => rows.some((row) =>
    (row.startTime ?? '').slice(0, 5) === start && (row.endTime ?? '').slice(0, 5) === end);
  return has(start1, end1) && has(start2, end2);
}
