const HEX: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

const UUIDV7_RE = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

/** Generates time-ordered UUIDv7 trace identifiers and compact 16-hex-char span IDs. */
export class TraceIdGenerator {
  static newTraceId(nowMs: number = Date.now()): string {
    const ts = Math.max(0, Math.floor(nowMs));
    const bytes = randomBytes(16);
    // 48-bit big-endian Unix timestamp in milliseconds
    bytes[0] = Math.floor(ts / 0x10000000000) & 0xff;
    bytes[1] = Math.floor(ts / 0x100000000) & 0xff;
    bytes[2] = (ts >>> 24) & 0xff;
    bytes[3] = (ts >>> 16) & 0xff;
    bytes[4] = (ts >>> 8) & 0xff;
    bytes[5] = ts & 0xff;
    // Version 7
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    // RFC 4122 variant 10xx
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return (
      `${HEX[bytes[0]]}${HEX[bytes[1]]}${HEX[bytes[2]]}${HEX[bytes[3]]}`
      + `-${HEX[bytes[4]]}${HEX[bytes[5]]}`
      + `-${HEX[bytes[6]]}${HEX[bytes[7]]}`
      + `-${HEX[bytes[8]]}${HEX[bytes[9]]}`
      + `-${HEX[bytes[10]]}${HEX[bytes[11]]}${HEX[bytes[12]]}${HEX[bytes[13]]}${HEX[bytes[14]]}${HEX[bytes[15]]}`
    );
  }

  static newSpanId(): string {
    const bytes = randomBytes(8);
    return `${HEX[bytes[0]]}${HEX[bytes[1]]}${HEX[bytes[2]]}${HEX[bytes[3]]}${HEX[bytes[4]]}${HEX[bytes[5]]}${HEX[bytes[6]]}${HEX[bytes[7]]}`;
  }

  static traceTimestampMs(traceId: string): number | null {
    const match = UUIDV7_RE.exec(traceId.trim());
    if (!match) return null;
    const hi = Number.parseInt(match[1], 16);
    const lo = Number.parseInt(match[2], 16);
    return hi * 0x10000 + lo;
  }
}

/**
 * Generate a time-ordered UUIDv7 trace identifier (first 48 bits carry Unix epoch ms).
 * @deprecated Use TraceIdGenerator.newTraceId(...) instead.
 */
export function newTraceId(nowMs: number = Date.now()): string {
  return TraceIdGenerator.newTraceId(nowMs);
}

/**
 * Generate a compact 16-hex-char span ID.
 * @deprecated Use TraceIdGenerator.newSpanId() instead.
 */
export function newSpanId(): string {
  return TraceIdGenerator.newSpanId();
}

/**
 * Extract the Unix epoch timestamp (ms) embedded in a UUIDv7 trace ID, or null if not UUIDv7.
 * @deprecated Use TraceIdGenerator.traceTimestampMs(...) instead.
 */
export function traceTimestampMs(traceId: string): number | null {
  return TraceIdGenerator.traceTimestampMs(traceId);
}
