// Hrana HTTP v2 value encoder/decoder and tabular result mapping (zero node:* imports).
import { Errors } from '@mosetta/core';
import { HranaError, SqliteValidationError } from './errors';
import type { IHranaStmtResult, THranaValue } from './hranaProtocol';
import type { IDatabaseQuery } from './types';

/** Encodes JavaScript values to Hrana v2 wire values and decodes Hrana wire results. */
export class HranaValueCodec {
  static toBinaryBytes(value: unknown): Uint8Array | null {
    if (value instanceof Uint8Array) {
      return value;
    }
    if (value instanceof ArrayBuffer) {
      return new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return null;
  }

  static encodeBase64(bytes: Uint8Array): string {
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
  }

  static decodeBase64(base64: string): Uint8Array {
    if (typeof base64 !== 'string') {
      throw new HranaError('Malformed Hrana blob value: base64 payload must be a string');
    }
    try {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    } catch (error) {
      throw new HranaError('Malformed Hrana blob value: invalid base64 payload', {
        parentError: Errors.toError(error),
      });
    }
  }

  /** Encodes a JavaScript SQL parameter value into a Hrana v2 wire value. */
  static encode(value: unknown): THranaValue {
    if (value === null || value === undefined) {
      return { type: 'null' };
    }
    if (typeof value === 'boolean') {
      return { type: 'integer', value: value ? '1' : '0' };
    }
    if (typeof value === 'bigint') {
      return { type: 'integer', value: value.toString() };
    }
    if (typeof value === 'number') {
      return HranaValueCodec.encodeNumber(value);
    }
    if (typeof value === 'string') {
      return { type: 'text', value };
    }
    const bytes = HranaValueCodec.toBinaryBytes(value);
    if (bytes) {
      return { type: 'blob', base64: HranaValueCodec.encodeBase64(bytes) };
    }
    throw new SqliteValidationError(`Unsupported SQL parameter type: ${typeof value}`, {
      field: 'params',
    });
  }

  /** Decodes a Hrana v2 wire value into its JavaScript representation (`blob` -> `Uint8Array`). */
  static decode(value: THranaValue): unknown {
    if (!value || typeof value !== 'object') {
      throw new HranaError('Malformed Hrana value: expected an object');
    }
    switch (value.type) {
      case 'null':
        return null;
      case 'integer':
        return HranaValueCodec.decodeInteger(value.value);
      case 'float':
        return HranaValueCodec.decodeFloat(value.value);
      case 'text':
        if (typeof value.value !== 'string') {
          throw new HranaError('Malformed Hrana text value: expected string');
        }
        return value.value;
      case 'blob':
        return HranaValueCodec.decodeBase64(value.base64);
      default:
        return Errors.assertNever(value, 'HranaValueCodec.decode');
    }
  }

  /** Converts a Hrana statement result payload into a portable `IDatabaseQuery`. */
  static toDatabaseQuery(result: IHranaStmtResult): IDatabaseQuery {
    if (!result || !HranaValueCodec.isArrayValue(result.cols) || !HranaValueCodec.isArrayValue(result.rows)) {
      throw new HranaError('Malformed Hrana statement result: expected cols and rows arrays');
    }
    const columns = result.cols.map((col, idx) => col.name ?? `col_${idx}`);
    const rows = result.rows.map((row) => row.map((cell) => HranaValueCodec.decode(cell)));
    const changes = Number(result.affected_row_count ?? 0);
    const lastRowId = result.last_insert_rowid === null || result.last_insert_rowid === undefined
      ? 0
      : Number(result.last_insert_rowid);
    return {
      columns,
      rows,
      changes,
      lastRowId,
      rowsRead: result.rows_read ?? rows.length,
      rowsWritten: result.rows_written ?? changes,
    };
  }

  /** Converts a single tabular row into a column-keyed record. */
  static rowToObject<T>(columns: readonly string[], row: readonly unknown[]): T {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i += 1) {
      out[columns[i]] = row[i];
    }
    return out as T;
  }

  private static isArrayValue(value: unknown): boolean {
    return Array.isArray(value);
  }

  private static encodeNumber(value: number): THranaValue {
    if (!Number.isFinite(value)) {
      throw new SqliteValidationError(`Non-finite numeric SQL parameter is not supported: ${String(value)}`, {
        field: 'params',
      });
    }
    if (Number.isSafeInteger(value)) {
      return { type: 'integer', value: String(value) };
    }
    return { type: 'float', value };
  }

  private static decodeInteger(raw: string): number {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new HranaError(`Malformed Hrana integer value: ${String(raw)}`);
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      throw new HranaError(`Malformed Hrana integer value: ${raw}`);
    }
    return parsed;
  }

  private static decodeFloat(raw: number): number {
    const parsed = Number(raw);
    if (Number.isNaN(parsed)) {
      throw new HranaError(`Malformed Hrana float value: ${String(raw)}`);
    }
    return parsed;
  }
}

/** @deprecated Use HranaValueCodec.encode(...) instead. */
export function encodeHranaValue(value: unknown): THranaValue {
  return HranaValueCodec.encode(value);
}

/** @deprecated Use HranaValueCodec.decode(...) instead. */
export function decodeHranaValue(value: THranaValue): unknown {
  return HranaValueCodec.decode(value);
}
