import { describe, expect, it } from 'vitest';
import { expandRiuDays } from './riu-image';
import { classifyHistoricalIncoming } from '../../lib/import-historical-conflicts';
import type { Shift } from '../../lib/types';

const toShift = (prefix: string, origin: Shift['origin']) => (row: ReturnType<typeof expandRiuDays>[number], index: number): Shift => ({
  id: `${prefix}-${index}`, date: row.date, startTime: row.startTime, endTime: row.endTime,
  shiftType: row.shiftType, location: row.shiftType ?? 'Regular', origin,
});

describe('RIU image import over existing past days', () => {
  const days = [
    { date: new Date('2026-12-01'), guard: false, holiday: false },
    { date: new Date('2026-12-11'), guard: true, holiday: false },
  ];

  it('identical past rows (already stored from an Excel) are recognised, never duplicated', async () => {
    const existing = expandRiuDays(days, 'excel').map(toShift('ex', 'IMP'));
    const incoming = expandRiuDays(days, 'png').map(toShift('in', 'IMP'));
    const result = await classifyHistoricalIncoming({
      incoming, snapshot: existing, smartServerReconciliation: true, requestDecision: async () => 'abort',
    });
    expect(result.upserts).toEqual([]);
    expect(result.identicalIncoming).toHaveLength(incoming.length);
    expect(result.working).toHaveLength(existing.length);
  });

  it('only genuinely new days are added', async () => {
    const existing = expandRiuDays(days.slice(0, 1), 'excel').map(toShift('ex', 'IMP'));
    const incoming = expandRiuDays(days, 'png').map(toShift('in', 'IMP'));
    const result = await classifyHistoricalIncoming({
      incoming, snapshot: existing, smartServerReconciliation: true, requestDecision: async () => 'abort',
    });
    expect(result.identicalIncoming).toHaveLength(3);
    expect(result.upserts.map(({ date }) => date)).toEqual(['2026-12-11', '2026-12-11', '2026-12-11']);
  });
});
