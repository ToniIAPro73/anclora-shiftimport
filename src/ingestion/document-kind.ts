export type DocumentKind = 'pdf' | 'image' | 'excel' | 'csv' | 'text' | 'unknown';

const KIND_BY_EXTENSION: Record<string, DocumentKind> = {
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  xlsx: 'excel',
  xls: 'excel',
  csv: 'csv',
};

/** Lightweight file classification for UI copy; parser libraries stay lazy. */
export function classifyDocument(file: File): DocumentKind {
  const name = file.name.toLowerCase();
  const dot = name.lastIndexOf('.');
  const extension = dot >= 0 ? name.slice(dot + 1) : '';
  const byExtension = KIND_BY_EXTENSION[extension];
  if (byExtension) return byExtension;

  const mime = file.type.toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.includes('pdf')) return 'pdf';
  if (mime.includes('spreadsheet') || mime.includes('excel')) return 'excel';
  if (mime.includes('csv')) return 'csv';
  if (mime.startsWith('text/')) return 'text';
  return 'unknown';
}
