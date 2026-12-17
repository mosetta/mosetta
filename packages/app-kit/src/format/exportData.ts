// RFC 4180 CSV serializer (with spreadsheet formula neutralization) and SSR-safe browser blob download.

export interface ICsvColumn<T extends Readonly<Record<string, unknown>>> {
  readonly key: keyof T & string;
  readonly header?: string;
  readonly format?: (value: unknown, row: T) => string;
}

export interface IToCsvOptions<T extends Readonly<Record<string, unknown>>> {
  readonly columns?: readonly ICsvColumn<T>[];
  readonly delimiter?: string;
  readonly includeHeader?: boolean;
  readonly bom?: boolean;
  readonly sanitizeFormulas?: boolean;
}

export interface IObjectUrlApi {
  createObjectURL(obj: Blob): string;
  revokeObjectURL(url: string): void;
}

export interface IDownloadBlobOptions {
  readonly mimeType?: string;
  readonly doc?: Document | null;
  readonly urlApi?: IObjectUrlApi | null;
}

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

function stringifyCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return JSON.stringify(value);
}

function escapeCsvCell(raw: string, delimiter: string, sanitizeFormulas: boolean): string {
  const safe = sanitizeFormulas && FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  const needsQuotes = safe.includes(delimiter) || safe.includes('"') || safe.includes('\n') || safe.includes('\r');
  if (!needsQuotes) return safe;
  return `"${safe.replaceAll('"', '""')}"`;
}

function resolveColumns<T extends Readonly<Record<string, unknown>>>(
  rows: readonly T[],
  columns?: readonly ICsvColumn<T>[],
): readonly ICsvColumn<T>[] {
  if (columns) return columns;
  if (rows.length === 0) return [];
  const keys = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) keys.add(key);
  }
  return Array.from(keys, (key) => ({ key: key as keyof T & string }));
}

/** Serializes tabular records into an RFC 4180 CSV string with optional formula-injection protection. */
export function toCsv<T extends Readonly<Record<string, unknown>>>(
  rows: readonly T[],
  options: IToCsvOptions<T> = {},
): string {
  const cols = resolveColumns(rows, options.columns);
  if (cols.length === 0) return '';
  const delimiter = options.delimiter ?? ',';
  const includeHeader = options.includeHeader !== false;
  const sanitizeFormulas = options.sanitizeFormulas !== false;
  const lines: string[] = [];

  if (includeHeader) {
    lines.push(cols.map((col) => escapeCsvCell(col.header ?? col.key, delimiter, sanitizeFormulas)).join(delimiter));
  }
  for (const row of rows) {
    const cells = cols.map((col) => {
      const value = row[col.key];
      const text = col.format ? col.format(value, row) : stringifyCell(value);
      return escapeCsvCell(text, delimiter, sanitizeFormulas);
    });
    lines.push(cells.join(delimiter));
  }
  const body = lines.join('\r\n');
  return options.bom ? `\uFEFF${body}` : body;
}

function toBlobPayload(content: Blob | string | Uint8Array, mimeType: string): Blob {
  if (content instanceof Blob) return content;
  if (content instanceof Uint8Array) {
    const copy = new Uint8Array(content.byteLength);
    copy.set(content);
    return new Blob([copy.buffer], { type: mimeType });
  }
  return new Blob([content], { type: mimeType });
}

/** Triggers a browser file download for a Blob, string, or Uint8Array; returns false safely in SSR/Node. */
export function downloadBlob(
  content: Blob | string | Uint8Array,
  filename: string,
  options: IDownloadBlobOptions = {},
): boolean {
  const doc = options.doc !== undefined ? options.doc : (typeof document !== 'undefined' ? document : null);
  const urlApi = options.urlApi !== undefined
    ? options.urlApi
    : (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL : null);
  if (!doc || !urlApi || !doc.body) return false;

  const blob = toBlobPayload(content, options.mimeType ?? 'application/octet-stream');
  const href = urlApi.createObjectURL(blob);
  const link = doc.createElement('a');
  link.href = href;
  link.download = filename;
  link.style.display = 'none';
  doc.body.appendChild(link);
  try {
    link.click();
    return true;
  } finally {
    link.remove();
    urlApi.revokeObjectURL(href);
  }
}
