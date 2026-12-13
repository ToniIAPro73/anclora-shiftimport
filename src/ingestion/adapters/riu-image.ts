import type { CalendarImportContext, ParsedCalendarShift } from '../../lib/import-types';

const MONTHS = [
  'ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO',
  'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE',
];

const HOURS = {
  guard: ['09:30', '13:30', '14:00', '18:00'],
  guardWeek: ['08:00', '14:30', '15:00', '16:30'],
  friday: ['08:00', '13:30', '14:00', '14:30'],
  regular: ['08:00', '14:30', '15:00', '17:00'],
};

const normalizeRiuName = (value: string): string => value
  .normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase().replace(/[^A-Z]+/g, ' ').trim();

type Crop = { x: number; y: number; width: number; height: number };
type ReadCrop = (crop: Crop) => Promise<string>;
type Day = { date: Date; holiday: boolean; guard: boolean };

function requireLayout(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unrecognized RIU schedule layout');
}

function consecutiveRuns(values: number[]): number[][] {
  const runs: number[][] = [];
  for (const value of values) {
    const last = runs.at(-1);
    if (last && value === last.at(-1)! + 1) last.push(value);
    else runs.push([value]);
  }
  return runs;
}

const monday = (date: Date) => +date - ((date.getUTCDay() + 6) % 7) * 86_400_000;

export function expandRiuDays(days: Day[], format: string): ParsedCalendarShift[] {
  const guardWeeks = new Set(days.filter(({ guard }) => guard).map(({ date }) => monday(date)));
  return days.flatMap(({ date, guard, holiday }) => {
    const weekday = date.getUTCDay();
    if (holiday || weekday === 0 || weekday === 6) return [];
    const [start1, end1, start2, end2] = guard ? HOURS.guard
      : guardWeeks.has(monday(date)) ? HOURS.guardWeek : weekday === 5 ? HOURS.friday : HOURS.regular;
    return [[start1, end1, 'Regular'], [end1, start2, 'Comida'], [start2, end2, 'Regular']].map(([startTime, endTime, shiftType]) => ({
      date: date.toISOString().slice(0, 10), startTime, endTime, shiftType,
      sourceFormat: format, origin: 'IMP', rawText: guard ? 'X' : '', isValid: true, confidence: 1,
    }));
  });
}

/** Read the two complete month grids of a RIU screenshot. OCR establishes the
 * month and employee labels. Column positions and fill colors disambiguate
 * marks from the running count, adjacent employees and non-working days. */
export async function readRiuGrid(
  image: ImageData, read: ReadCrop, sourceName: string, context: CalendarImportContext,
): Promise<{ days: Day[]; periods: CalendarImportContext[] }> {
  const { width, height, data } = image;
  requireLayout(width >= 750 && height >= 145 && width / height >= 3 && width / height <= 8);
  const xValues = Array.from({ length: width }, (_, index) => index);
  const yValues = Array.from({ length: height }, (_, index) => index);
  const pixel = (x: number, y: number) => {
    const offset = (y * width + x) * 4;
    return [data[offset], data[offset + 1], data[offset + 2]];
  };
  const dark = (x: number, y: number) => pixel(x, y).every((channel) => channel < 75);
  const green = (rgb: number[]) => rgb[1] > 145 && rgb[1] - rgb[0] > 48 && rgb[1] - rgb[2] > 100;
  const yellow = ([r, g, b]: number[]) => r > 230 && g > 230 && b >= 115 && b <= 200;
  const titleRows = yValues.slice(0, Math.ceil(height * 0.12)).filter((y) =>
    xValues.filter((x) => yellow(pixel(x, y))).length > width * 0.49);
  const titleBottom = titleRows.at(-1);
  requireLayout(titleBottom !== undefined && titleRows.length >= 5);
  const titleTop = titleRows[0];

  const dateHeader = yValues.slice(titleBottom + 3, titleBottom + 3 + titleRows.length);
  const verticals = consecutiveRuns(xValues.filter((x) => x > width * 0.18 &&
    dateHeader.filter((y) => dark(x, y)).length >= dateHeader.length * 0.9));
  const bounds = verticals.slice(-3).map((line) => line[0]);
  const [left, middle, right] = bounds;
  requireLayout(bounds.length === 3 && left < width * 0.45 && right > width * 0.98 &&
    middle - left > width * 0.29 && right - middle > width * 0.29);

  const readMonth = async (start: number, end: number) => {
    const inset = Math.round((end - start) * 0.25);
    const label = (await read({ x: start + inset, y: titleTop, width: end - start - inset * 2,
      height: titleBottom - titleTop + 1 })).trim().toUpperCase();
    const [name, year] = label.split(/\s+/);
    const month = MONTHS.indexOf(name);
    requireLayout(month !== -1 && (!year || /^20\d\d$/.test(year)));
    return { month, year: year ? Number(year) : null };
  };

  const first = await readMonth(left, middle);
  const second = await readMonth(middle, right);
  requireLayout(second.month === (first.month + 1) % 12);
  const yearOffset = Number(first.month === 11);
  const firstYear = first.year ?? (second.year !== null ? second.year - yearOffset
    : context.year - Number(context.month === second.month && yearOffset === 1));
  requireLayout(second.year === null || second.year === firstYear + yearOffset);
  const periods = [{ month: first.month, year: firstYear }, { month: second.month, year: firstYear + yearOffset }];

  const labelWidth = Math.round(left * 0.35);
  const labelXs = xValues.slice(0, labelWidth);
  const horizontal = consecutiveRuns(yValues.filter((y) => y > titleBottom * 3 &&
    labelXs.filter((x) => dark(x, y)).length > labelWidth * 0.46)).map((row) => row.at(-1)!);
  const targetName = normalizeRiuName(sourceName);
  requireLayout(targetName.length >= 3);
  const employeeRows: Crop[] = [];
  for (let index = 1; index < horizontal.length; index++) {
    const y = horizontal[index - 1] + 1;
    const rowHeight = horizontal[index] - y;
    if (rowHeight < titleRows.length * 0.6 || rowHeight > titleRows.length * 1.8) continue;
    if (!labelXs.some((x) => x < labelWidth * 0.7 &&
      yValues.slice(y + 2, y + rowHeight - 2).some((line) => dark(x, line)))) continue;
    const crop = { x: 0, y, width: Math.round(left * 0.4), height: rowHeight };
    if (normalizeRiuName(await read(crop)) === targetName) employeeRows.push(crop);
  }
  requireLayout(employeeRows.length === 1);
  const employeeRow = employeeRows[0];

  const days: Day[] = [];
  for (const [index, { month, year }] of periods.entries()) {
    const start = bounds[index];
    const end = bounds[index + 1];
    const count = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const columnWidth = (end - start) / count;
    requireLayout(columnWidth >= 8 && columnWidth <= 52);
    for (let day = 1; day <= count; day++) {
      const date = new Date(Date.UTC(year, month, day));
      const x = Math.round(start + columnWidth * (day - 0.5));
      const background = pixel(x, employeeRow.y + 1);
      const holiday = green(background);
      const grey = background[0] >= 175 && background[0] <= 238 &&
        Math.max(...background) - Math.min(...background) <= 15;
      const weekend = [0, 6].includes(date.getUTCDay());
      requireLayout(holiday || weekend === grey);
      let guard = false;
      if (!holiday && !weekend) {
        const halfWidth = Math.round(columnWidth * 0.32);
        const mark = { x: x - halfWidth, y: employeeRow.y + 1, width: halfWidth * 2 + 1,
          height: employeeRow.height - 2 };
        const inkRows = yValues.slice(mark.y, mark.y + mark.height).map((line) =>
          xValues.slice(mark.x, mark.x + mark.width).filter((column) => {
            const rgb = pixel(column, line);
            return Math.min(...rgb) < 155 || green(rgb);
          })).filter((columns) => columns.length > 0);
        if (inkRows.length > 0) {
          const span = (columns: number[]) => columns.at(-1)! - columns[0] + 1;
          const center = inkRows[Math.floor(inkRows.length / 2)];
          const top = inkRows.slice(0, Math.ceil(inkRows.length / 4));
          const bottom = inkRows.slice(-Math.ceil(inkRows.length / 4));
          // The X has two outer arms at each end and converges at its center.
          // Refuse to infer hours when another mark appears in the source row.
          const hasArms = (rows: number[][]) => rows.some((columns) =>
            columns[0] < center[0] && columns.at(-1)! > center.at(-1)! &&
            span(columns) >= span(center) * 1.5);
          requireLayout(inkRows.length >= mark.height * 0.4 && hasArms(top) && hasArms(bottom));
          guard = true;
        }
      }
      days.push({ date, holiday, guard });
    }
  }
  return { days, periods };
}

export async function analyzeRiuImage(file: File, sourceName: string, context: CalendarImportContext) {
  requireLayout(file.size <= 12 * 1024 * 1024);
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  const drawing = canvas.getContext('2d', { willReadFrequently: true });
  try {
    requireLayout(drawing && bitmap.width * bitmap.height <= 12_000_000);
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    drawing.drawImage(bitmap, 0, 0);
  } finally {
    bitmap.close();
  }
  const { createWorker, PSM } = await import('tesseract.js');
  const worker = await createWorker('spa');
  const cropCanvas = document.createElement('canvas');
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
    const result = await readRiuGrid(drawing.getImageData(0, 0, canvas.width, canvas.height), async (crop) => {
      const scale = 3;
      const border = 16;
      cropCanvas.width = crop.width * scale + border * 2;
      cropCanvas.height = crop.height * scale + border * 2;
      const cropped = cropCanvas.getContext('2d');
      requireLayout(cropped);
      cropped.fillStyle = '#fff';
      cropped.fillRect(0, 0, cropCanvas.width, cropCanvas.height);
      cropped.imageSmoothingQuality = 'high';
      cropped.drawImage(canvas, crop.x, crop.y, crop.width, crop.height, border, border, crop.width * scale, crop.height * scale);
      return (await worker.recognize(cropCanvas)).data.text;
    }, sourceName, context);
    const format = file.type.split('/')[1] || file.name.split('.').at(-1) || 'image';
    return { periods: result.periods, shifts: expandRiuDays(result.days, format) };
  } finally {
    await worker.terminate();
  }
}
