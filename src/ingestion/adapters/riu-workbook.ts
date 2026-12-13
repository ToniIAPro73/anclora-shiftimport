import ExcelJS from 'exceljs';
import type { ParsedCalendarShift } from '../../lib/import-types';

type RiuEmployee = { name: string; externalId: string; area: string };

export async function buildRiuWorkbook(shifts: ParsedCalendarShift[], employee: RiuEmployee) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Turnos', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = [
    { header: 'Fecha', width: 15 },
    { header: 'Empleado', width: 28 },
    { header: 'ID', width: 12 },
    { header: 'Área', width: 14 },
    { header: 'Tipo', width: 16 },
    { header: 'Inicio', width: 12 },
    { header: 'Fin', width: 12 },
    { header: 'Tramo', width: 12 },
  ];
  const segmentByDate = new Map<string, number>();
  for (const shift of shifts) {
    const segment = (segmentByDate.get(shift.date) ?? 0) + 1;
    segmentByDate.set(shift.date, segment);
    sheet.addRow([
      shift.date, employee.name, employee.externalId, employee.area,
      shift.shiftType ?? 'Regular', shift.startTime, shift.endTime, segment,
    ]);
  }
  sheet.getRow(1).font = { bold: true };
  sheet.autoFilter = { from: 'A1', to: `H${sheet.rowCount}` };
  return workbook.xlsx.writeBuffer();
}
