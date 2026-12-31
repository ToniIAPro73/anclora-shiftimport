import { describe, expect, it } from 'vitest';
import { setupLocalStorageMock } from '../../test-utils/local-storage';
import { buildShiftEntriesForDay } from './shift-builder';
import { codeOverridesFromLearning, IGNORED_LEARNED_TOKEN } from './shift-code-profile';
import { mergeShiftTypeOverrides, SHIFT_TYPE_PRESET_EXAMPLE } from '../../lib/shift-types';

setupLocalStorageMock();

const summarize = (shifts: ReturnType<typeof buildShiftEntriesForDay>) =>
  shifts.map((shift) => ({
    date: shift.date,
    startTime: shift.startTime,
    endTime: shift.endTime,
    shiftType: shift.shiftType,
    isValid: shift.isValid,
  }));

describe('buildShiftEntriesForDay', () => {
  it('builds a Libre shift for an OFF token', () => {
    expect(summarize(buildShiftEntriesForDay('2026-08-02', ['OFF']))).toEqual([
      { date: '2026-08-02', startTime: '', endTime: '', shiftType: 'Libre', isValid: true },
    ]);
  });

  it('builds a Regular shift crossing midnight', () => {
    expect(summarize(buildShiftEntriesForDay('2026-08-01', ['17:00-01:00']))).toEqual([
      { date: '2026-08-01', startTime: '17:00', endTime: '01:00', shiftType: 'Regular', isValid: true },
    ]);
  });

  it('splits a split shift into two entries', () => {
    expect(summarize(buildShiftEntriesForDay('2026-08-04', ['08:00-12:00 -- 16:00-20:00']))).toEqual([
      { date: '2026-08-04', startTime: '08:00', endTime: '12:00', shiftType: 'Regular', isValid: true },
      { date: '2026-08-04', startTime: '16:00', endTime: '20:00', shiftType: 'Regular', isValid: true },
    ]);
  });

  it('marks an odd trailing time as incomplete', () => {
    expect(summarize(buildShiftEntriesForDay('2026-08-03', ['17:00']))).toEqual([
      { date: '2026-08-03', startTime: '17:00', endTime: '??:??', shiftType: 'Regular', isValid: false },
    ]);
  });

  it('returns nothing for an empty cell', () => {
    expect(buildShiftEntriesForDay('2026-08-06', [''])).toEqual([]);
  });

  it.each(['2026-08-01', '2026-09-07', '2026-10-01'])('builds Libre for AJ on %s when preset is loaded', (date) => {
    mergeShiftTypeOverrides(SHIFT_TYPE_PRESET_EXAMPLE);
    expect(summarize(buildShiftEntriesForDay(date, ['AJ']))).toEqual([
      { date, startTime: '', endTime: '', shiftType: 'Libre', isValid: true },
    ]);
    expect(summarize(buildShiftEntriesForDay(date, ['AJ [2]']))).toEqual([
      { date, startTime: '', endTime: '', shiftType: 'Libre', isValid: true },
    ]);
  });

  it('builds Libre identically for DL and AJ', () => {
    mergeShiftTypeOverrides(SHIFT_TYPE_PRESET_EXAMPLE);
    expect(summarize(buildShiftEntriesForDay('2026-08-02', ['DL']))).toEqual([
      { date: '2026-08-02', startTime: '', endTime: '', shiftType: 'Libre', isValid: true },
    ]);
    expect(summarize(buildShiftEntriesForDay('2026-08-03', ['AJ', '']))).toEqual([
      { date: '2026-08-03', startTime: '', endTime: '', shiftType: 'Libre', isValid: true },
    ]);
  });

  it('applies an explicit learned ignore without creating a parsed record', () => {
    const mappings = codeOverridesFromLearning({
      tokenAliases: { UNKNOWN: IGNORED_LEARNED_TOKEN },
      offTokens: [],
    });
    expect(buildShiftEntriesForDay('2026-08-04', ['UNKNOWN'], mappings)).toEqual([]);
  });

  it('resolves DL and AJ to Libre without loading the preset', () => {
    expect(buildShiftEntriesForDay('2026-08-03', ['DL'])).toMatchObject([
      { date: '2026-08-03', startTime: '', endTime: '', shiftType: 'Libre', isValid: true },
    ]);
    expect(buildShiftEntriesForDay('2026-08-04', ['AJ'])).toMatchObject([
      { date: '2026-08-04', startTime: '', endTime: '', shiftType: 'Libre', isValid: true },
    ]);
    expect(buildShiftEntriesForDay('2026-08-05', ['DLV'])).toEqual([]);
  });
});
