// Zero-dependency SQLite value serialization, write normalization, pagination clamps, and error mapping.
import { Errors } from '@mosetta/core';

export interface IBlobCellValue {
  readonly __mosettaType: 'blob';
  readonly byteLength: number;
  readonly previewHex: string;
}

export type TSerializedCellValue = string | number | boolean | null | IBlobCellValue;

export interface ISqliteHttpError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export type TNormalizedWriteValue
  = | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly message: string };

/** Clamps a pagination or query row limit into `[1, max]`. */
export function clampRowLimit(raw: unknown, fallback: number, max: number): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return fallback;
  const int = Math.trunc(num);
  if (int < 1) return 1;
  return int > max ? max : int;
}

/** Clamps a pagination offset to a non-negative safe integer. */
export function clampOffset(raw: unknown): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.trunc(num);
}

/** Safely converts an unknown scalar SQLite value to a string without `[object Object]` coercion. */
export function scalarToText(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') return String(raw);
  try {
    return JSON.stringify(raw) ?? '';
  } catch {
    // fallback: circular or non-JSON value renders as empty string
    return '';
  }
}

/** Validates and normalizes a cell value intended for SQLite INSERT/UPDATE binding. */
export function normalizeWriteValue(raw: unknown): TNormalizedWriteValue {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === 'string') return { ok: true, value: raw };
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { ok: true, value: raw } : { ok: false, message: 'Numeric values must be finite numbers' };
  }
  if (typeof raw === 'boolean') return { ok: true, value: raw ? 1 : 0 };
  return { ok: false, message: 'Cell values must be string, number, boolean, or null (BLOB editing is read-only)' };
}

function bytesOf(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

/** Serializes any SQLite cell value into JSON-safe wire representation (including BLOB metadata and BigInt). */
export function serializeCellValue(raw: unknown): TSerializedCellValue {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return raw;
  if (typeof raw === 'bigint') {
    const asNumber = Number(raw);
    return Number.isSafeInteger(asNumber) ? asNumber : raw.toString();
  }
  const bytes = bytesOf(raw);
  if (bytes) {
    const sample = bytes.subarray(0, 16);
    const previewHex = Array.from(sample, (b) => b.toString(16).padStart(2, '0')).join('');
    return { __mosettaType: 'blob', byteLength: bytes.byteLength, previewHex };
  }
  return scalarToText(raw);
}

/** Maps raw SQLite constraint and syntax errors to clean HTTP status codes and safe messages. */
export function formatSqliteError(caught: unknown): ISqliteHttpError {
  const message = Errors.toError(caught).message.trim() || 'Database query failed';
  const upper = message.toUpperCase();
  if (upper.includes('UNIQUE CONSTRAINT') || upper.includes('PRIMARY KEY CONSTRAINT')) {
    return { status: 409, code: 'CONSTRAINT_UNIQUE', message };
  }
  if (upper.includes('NOT NULL CONSTRAINT') || upper.includes('CHECK CONSTRAINT') || upper.includes('FOREIGN KEY CONSTRAINT')) {
    return { status: 400, code: 'CONSTRAINT_VIOLATION', message };
  }
  if (upper.includes('NO SUCH TABLE') || upper.includes('NO SUCH COLUMN') || upper.includes('SYNTAX ERROR') || upper.includes('SQLITE')) {
    return { status: 400, code: 'SQL_ERROR', message };
  }
  return { status: 400, code: 'DATABASE_ERROR', message };
}
