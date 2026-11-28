import type {
  ITelemetryContext,
  ITelemetryEvent,
  ITelemetryEventInput,
  TTelemetryAttrValue,
  TTelemetryAttrs,
  TTelemetryKind,
  TTelemetryLevel,
  TTelemetryStage,
} from './types';

const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{8,}|ms[ia]_[A-Za-z0-9._-]{8,}|gh[pousr]_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const ATTR_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,47}$/;
const DYNAMIC_KEY_RE = /(?:[0-9a-f]{8}-[0-9a-f]{4}|[0-9a-f]{12,}|\d{6,})/i;
const SENSITIVE_KEY_RE = /(?:password|passwd|secret|token|cookie|authorization|api[_-]?key|private[_-]?key)/i;

export const TELEMETRY_MAX_ATTR_KEYS = 32;
export const TELEMETRY_MAX_ATTR_STRING = 512;
export const TELEMETRY_MAX_ATTR_BYTES = 4096;
export const TELEMETRY_MAX_MESSAGE = 1024;
export const TELEMETRY_MAX_NAME = 96;

const VALID_KINDS = new Set<TTelemetryKind>(['event', 'log', 'metric', 'error']);
const VALID_LEVELS = new Set<TTelemetryLevel>(['debug', 'info', 'warn', 'error']);
const VALID_STAGES = new Set<TTelemetryStage>(['edge', 'gate', 'route', 'ssr', 'action', 'client', 'worker']);

export interface IExtractedErrorInfo {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly code?: string;
}

export interface IErrorFingerprintParts {
  readonly tileBrand?: string;
  readonly tileName?: string;
  readonly tileSide?: string;
  readonly errorName?: string;
  readonly message?: string;
}

function stripControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code < 32 && code !== 9 && code !== 10 && code !== 13 ? ' ' : text[i];
  }
  return out;
}

function redactRawText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripControlChars(value.replace(SECRET_RE, '[REDACTED]')).trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function pickShort(primary: unknown, fallback: unknown, max: number): string {
  const val = primary !== undefined ? primary : fallback;
  return redactRawText(typeof val === 'string' ? val : '', max);
}

function normalizeErrorTemplate(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/'[^']{1,80}'/g, '\'<s>\'')
    .replace(/"[^"]{1,80}"/g, '"<s>"')
    .slice(0, 240);
}

function normalizeIsoTimestamp(ts: string | number | undefined, nowMs: number): string {
  let ms = nowMs;
  if (typeof ts === 'number' && Number.isFinite(ts)) ms = ts;
  else if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  const minMs = nowMs - 24 * 60 * 60 * 1000;
  const maxMs = nowMs + 5 * 60 * 1000;
  if (ms < minMs || ms > maxMs) ms = nowMs;
  return new Date(ms).toISOString();
}

function coerceAttrValue(
  rawValue: unknown,
): { readonly ok: true; readonly value: TTelemetryAttrValue } | { readonly ok: false } {
  if (rawValue === null || rawValue === undefined) return { ok: true, value: null };
  if (typeof rawValue === 'boolean') return { ok: true, value: rawValue };
  if (typeof rawValue === 'number') return Number.isFinite(rawValue) ? { ok: true, value: rawValue } : { ok: false };
  if (typeof rawValue === 'string') return { ok: true, value: redactRawText(rawValue, TELEMETRY_MAX_ATTR_STRING) };
  try {
    return { ok: true, value: redactRawText(JSON.stringify(rawValue), TELEMETRY_MAX_ATTR_STRING) };
  } catch {
    // safe: unserializable attribute values are skipped instead of crashing telemetry emission
    return { ok: false };
  }
}

function resolveStage(inputStage: TTelemetryStage | undefined, contextStage: TTelemetryStage | undefined): TTelemetryStage {
  if (inputStage && VALID_STAGES.has(inputStage)) return inputStage;
  if (contextStage && VALID_STAGES.has(contextStage)) return contextStage;
  return 'worker';
}

function clampMetric(value: number | undefined, max?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return max !== undefined ? Math.max(0, Math.min(max, Math.trunc(value))) : Math.max(0, Math.round(value * 100) / 100);
}

function resolveTileFields(input: ITelemetryEventInput, context: ITelemetryContext): {
  readonly tileBrand: string;
  readonly tileName: string;
  readonly tileVersion: string;
  readonly tileSide: string;
  readonly nodeId: string;
} {
  return {
    tileBrand: pickShort(input.tileBrand, context.tile?.brand, 64),
    tileName: pickShort(input.tileName, context.tile?.name, 64),
    tileVersion: pickShort(input.tileVersion, context.tile?.version, 32),
    tileSide: pickShort(input.tileSide, context.tile?.side, 24),
    nodeId: pickShort(input.nodeId, context.tile?.nodeId, 80),
  };
}

function resolveOptionalSpans(input: ITelemetryEventInput, context: ITelemetryContext): {
  readonly spanId?: string;
  readonly parentSpanId?: string;
} {
  const spanId = input.spanId ?? context.spanId;
  const parentSpanId = input.parentSpanId ?? context.parentSpanId;
  return {
    ...(spanId ? { spanId: pickShort(spanId, undefined, 32) } : {}),
    ...(parentSpanId ? { parentSpanId: pickShort(parentSpanId, undefined, 32) } : {}),
  };
}

/** Sanitizes telemetry text, attributes, error details, fingerprints, and canonical event envelopes. */
export class TelemetrySanitizer {
  static fnv1a32(input: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  static redactText(value: unknown, maxLength = TELEMETRY_MAX_MESSAGE): string {
    return redactRawText(value, maxLength);
  }

  static isValidAttrKey(key: string): boolean {
    return ATTR_KEY_RE.test(key) && !DYNAMIC_KEY_RE.test(key);
  }

  static sanitizeAttrs(input: Record<string, unknown> | undefined | null): TTelemetryAttrs {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    const result: TTelemetryAttrs = {};
    let keys = 0;
    let bytes = 2;
    for (const [rawKey, rawValue] of Object.entries(input)) {
      if (keys >= TELEMETRY_MAX_ATTR_KEYS) break;
      if (!TelemetrySanitizer.isValidAttrKey(rawKey)) continue;
      if (SENSITIVE_KEY_RE.test(rawKey)) {
        result[rawKey] = '[REDACTED]';
        keys++;
        bytes += rawKey.length + 14;
        continue;
      }
      const coerced = coerceAttrValue(rawValue);
      if (!coerced.ok) continue;
      const entryBytes = rawKey.length + (typeof coerced.value === 'string' ? coerced.value.length + 6 : 12);
      if (bytes + entryBytes > TELEMETRY_MAX_ATTR_BYTES) break;
      result[rawKey] = coerced.value;
      keys++;
      bytes += entryBytes;
    }
    return result;
  }

  static extractErrorInfo(error: unknown): IExtractedErrorInfo {
    if (error instanceof Error) {
      const rec = error as unknown as Record<string, unknown>;
      const code = typeof rec.code === 'string' ? redactRawText(rec.code, 64) : undefined;
      const stack = typeof error.stack === 'string' ? redactRawText(error.stack, 1500) : undefined;
      return {
        name: redactRawText(error.name || 'Error', 64) || 'Error',
        message: redactRawText(error.message || 'error', TELEMETRY_MAX_MESSAGE) || 'error',
        ...(code ? { code } : {}),
        ...(stack ? { stack } : {}),
      };
    }
    return { name: typeof error, message: redactRawText(String(error), TELEMETRY_MAX_MESSAGE) || 'unknown error' };
  }

  static errorFingerprint(parts: IErrorFingerprintParts): string {
    const key = [
      parts.tileBrand ?? '',
      parts.tileName ?? '',
      parts.tileSide ?? '',
      parts.errorName ?? 'Error',
      normalizeErrorTemplate(parts.message ?? ''),
    ].join('|');
    return `err_${TelemetrySanitizer.fnv1a32(key)}_${TelemetrySanitizer.fnv1a32(`${key}#2`)}`;
  }

  static normalizeEvent(
    input: ITelemetryEventInput,
    context: ITelemetryContext = {},
    nowMs: number = Date.now(),
  ): ITelemetryEvent | null {
    const name = pickShort(input.name, undefined, TELEMETRY_MAX_NAME);
    if (!name) return null;
    const kind: TTelemetryKind = input.kind && VALID_KINDS.has(input.kind) ? input.kind : 'event';
    const level: TTelemetryLevel = input.level && VALID_LEVELS.has(input.level) ? input.level : kind === 'error' ? 'error' : 'info';
    const tile = resolveTileFields(input, context);
    const message = pickShort(input.message, undefined, TELEMETRY_MAX_MESSAGE);
    const explicitFp = pickShort(input.errorFingerprint, undefined, 48);
    const errorFingerprint = explicitFp || (kind === 'error' || level === 'error'
      ? TelemetrySanitizer.errorFingerprint({ tileBrand: tile.tileBrand, tileName: tile.tileName, tileSide: tile.tileSide, errorName: name, message })
      : '');

    return {
      ts: normalizeIsoTimestamp(input.ts, nowMs),
      projectId: pickShort(input.projectId, context.projectId, 80),
      traceId: pickShort(input.traceId, context.traceId, 64),
      ...resolveOptionalSpans(input, context),
      visitorHash: pickShort(input.visitorHash, context.visitorHash, 64),
      kind,
      level,
      name,
      stage: resolveStage(input.stage, context.stage),
      host: pickShort(input.host, context.host, 128),
      route: pickShort(input.route, context.route, 160),
      pageId: pickShort(input.pageId, context.pageId, 128),
      path: pickShort(input.path, context.path, 512),
      ...tile,
      statusCode: clampMetric(input.statusCode, 999),
      durationMs: clampMetric(input.durationMs),
      errorFingerprint,
      message,
      attrs: TelemetrySanitizer.sanitizeAttrs(input.attrs),
    };
  }
}

/** @deprecated Use TelemetrySanitizer.redactText(...) instead. */
export function redactText(value: unknown, maxLength = TELEMETRY_MAX_MESSAGE): string {
  return TelemetrySanitizer.redactText(value, maxLength);
}

/** @deprecated Use TelemetrySanitizer.isValidAttrKey(...) instead. */
export function isValidAttrKey(key: string): boolean {
  return TelemetrySanitizer.isValidAttrKey(key);
}

/** @deprecated Use TelemetrySanitizer.sanitizeAttrs(...) instead. */
export function sanitizeAttrs(input: Record<string, unknown> | undefined | null): TTelemetryAttrs {
  return TelemetrySanitizer.sanitizeAttrs(input);
}

/** @deprecated Use TelemetrySanitizer.extractErrorInfo(...) instead. */
export function extractErrorInfo(error: unknown): IExtractedErrorInfo {
  return TelemetrySanitizer.extractErrorInfo(error);
}

/** @deprecated Use TelemetrySanitizer.errorFingerprint(...) instead. */
export function errorFingerprint(parts: IErrorFingerprintParts): string {
  return TelemetrySanitizer.errorFingerprint(parts);
}

/** @deprecated Use TelemetrySanitizer.normalizeEvent(...) instead. */
export function normalizeEvent(
  input: ITelemetryEventInput,
  context: ITelemetryContext = {},
  nowMs: number = Date.now(),
): ITelemetryEvent | null {
  return TelemetrySanitizer.normalizeEvent(input, context, nowMs);
}
