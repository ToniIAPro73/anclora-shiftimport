import { describe, expect, it } from 'vitest';
import { isRiuGuardDay, isRiuOrganization } from './riu-schedule';

describe('RIU schedule', () => {
  it('recognises a guard day only by both guard work segments', () => {
    expect(isRiuGuardDay([{ startTime: '09:30', endTime: '13:30' }, { startTime: '13:30', endTime: '14:00' }, { startTime: '14:00', endTime: '18:00' }])).toBe(true);
    expect(isRiuGuardDay([{ startTime: '09:30:00', endTime: '13:30:00' }, { startTime: '14:00:00', endTime: '18:00:00' }])).toBe(true);
    expect(isRiuGuardDay([{ startTime: '08:00', endTime: '14:30' }, { startTime: '15:00', endTime: '16:30' }])).toBe(false);
    expect(isRiuGuardDay([{ startTime: '09:30', endTime: '13:30' }])).toBe(false);
    expect(isRiuGuardDay([])).toBe(false);
  });

  it('applies only to the Mindata-RIU organization', () => {
    expect(isRiuOrganization(' Mindata-RIU ')).toBe(true);
    expect(isRiuOrganization('ShiftImport')).toBe(false);
    expect(isRiuOrganization(null)).toBe(false);
  });
});
