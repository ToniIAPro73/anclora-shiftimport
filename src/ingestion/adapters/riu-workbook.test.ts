import { describe, expect, it } from 'vitest';
import { expandRiuDays } from './riu-image';
import { buildRiuWorkbook } from './riu-workbook';
import { normalizeStructuredRows } from './structured-rows';
import ExcelJS from 'exceljs';

describe('RIU generated workbook', () => {
  it('round-trips Regular and Comida segments without deduplicating them by day', async () => {
    const shifts = expandRiuDays([
      { date: new Date('2027-01-04'), guard: false, holiday: false },
      { date: new Date('2027-01-08'), guard: false, holiday: false },
    ], 'png');
    const buffer = await buildRiuWorkbook(shifts, { name: 'Ana Soler', externalId: 'A1', area: 'RIU' });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as ArrayBuffer);
    const sheet = workbook.getWorksheet('Turnos')!;
    const rows = sheet.getSheetValues().slice(2).map((row) => (row as unknown[]).slice(1).map(String));
    expect(rows).toHaveLength(6);
    expect(rows.map((row) => [row[0], row[4], row[5], row[6], row[7]])).toEqual([
      ['2027-01-04', 'Regular', '08:00', '14:30', '1'], ['2027-01-04', 'Comida', '14:30', '15:00', '2'],
      ['2027-01-04', 'Regular', '15:00', '17:00', '3'], ['2027-01-08', 'Regular', '08:00', '13:30', '1'],
      ['2027-01-08', 'Comida', '13:30', '14:00', '2'], ['2027-01-08', 'Regular', '14:00', '14:30', '3'],
    ]);
    const normalized = normalizeStructuredRows(rows.map(([date, employeeName, externalEmployeeId, areaName, shiftType, startTime, endTime]) => ({
      date, employeeName, externalEmployeeId, areaName, shiftType, startTime, endTime, splitShift: true,
    })));
    expect(normalized.diagnostics.filter(({ code }) => code === 'DUPLICATE_RECORD')).toEqual([]);
    expect(normalized.employees.flatMap((employee) => employee.shifts).map(({ shiftType }) => shiftType)).toEqual(['Regular', 'Comida', 'Regular', 'Regular', 'Comida', 'Regular']);
  });
});
