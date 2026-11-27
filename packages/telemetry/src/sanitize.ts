import type { ITelemetryContext, ITelemetryEvent, ITelemetryEventInput, TTelemetryAttrs, TTelemetryKind, TTelemetryLevel, TTelemetryStage } from './types';

const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{8,}|ms[ia]_[A-Za-z0-9._-]{8,}|gh[pousr]_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

// Reject dynamic high-cardinality key names like `item_550e8400-e29b-...` or long hex keys.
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

function stripControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code < 32 && code !== 9 && code !== 10 && code !== 13 ? ' ' : text[i];
  }
  return out;
}

/** Redact known credential shapes and collapse whitespace. */
export function redactText(value: unknown, maxLength = TELEMETRY_MAX_MESSAGE): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripControlChars(value.replace(SECRET_RE, '[REDACTED]')).trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/** Validate an attribute key for ClickHouse JSON subcolumn safety and query filtering. */
export function isValidAttrKey(key: string): boolean {
  return ATTR_KEY_RE.test(key) && !DYNAMIC_KEY_RE.test(key);
}

/** Sanitize and bound arbitrary user-provided event attributes to a flat, safe record. */
export function sanitizeAttrs(input: Record<string, unknown> | undefined | null): TTelemetryAttrs {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const result: TTelemetryAttrs = {};
  let keys = 0;
  let bytes = 2;
  for (const [rawKey, rawValue] of Object.entries(input)) {
    if (keys >= TELEMETRY_MAX_ATTR_KEYS) break;
    if (!isValidAttrKey(rawKey)) continue;
    if (SENSITIVE_KEY_RE.test(rawKey)) {
      result[rawKey] = '[REDACTED]';
      keys++;
      bytes += rawKey.length + 14;
      continue;
    }
    let clean: string | number | boolean | null;
    if (rawValue === null || rawValue === undefined) {
      clean = null;
    } else if (typeof rawValue === 'boolean') {
      clean = rawValue;
    } else if (typeof rawValue === 'number') {
      if (!Number.isFinite(rawValue)) continue;
      clean = rawValue;
    } else if (typeof rawValue === 'string') {
      clean = redactText(rawValue, TELEMETRY_MAX_ATTR_STRING);
    } else {
      try {
        clean = redactText(JSON.stringify(rawValue), TELEMETRY_MAX_ATTR_STRING);
      } catch {
        continue;
      }
    }
    const entryBytes = rawKey.length + (typeof clean === 'string' ? clean.length + 6 : 12);
    if (bytes + entryBytes > TELEMETRY_MAX_ATTR_BYTES) break;
    result[rawKey] = clean;
    keys++;
    bytes += entryBytes;
  }
  return result;
}

/** Extract safe details from any thrown value. */
export function extractErrorInfo(error: unknown): { readonly name: string; readonly message: string; readonly stack?: string; readonly code?: string } {
  if (error instanceof Error) {
    const rec = error as unknown as Record<string, unknown>;
    const code = typeof rec.code === 'string' ? redactText(rec.code, 64) : undefined;
    const stack = typeof error.stack === 'string' ? redactText(error.stack, 1500) : undefined;
    return {
      name: redactText(error.name || 'Error', 64) || 'Error',
      message: redactText(error.message || 'error', TELEMETRY_MAX_MESSAGE) || 'error',
      ...(code ? { code } : {}),
      ...(stack ? { stack } : {}),
    };
  }
  return {
    name: typeof error,
    message: redactText(String(error), TELEMETRY_MAX_MESSAGE) || 'unknown error',
  };
}

function fnv1a32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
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

/** Compute a stable short fingerprint for grouping repeated errors by tile, side, and template. */
export function errorFingerprint(parts: {
  readonly tileBrand?: string;
  readonly tileName?: string;
  readonly tileSide?: string;
  readonly errorName?: string;
  readonly message?: string;
}): string {
  const key = [
    parts.tileBrand ?? '',
    parts.tileName ?? '',
    parts.tileSide ?? '',
    parts.errorName ?? 'Error',
    normalizeErrorTemplate(parts.message ?? ''),
  ].join('|');
  return `err_${fnv1a32(key)}_${fnv1a32(`${key}#2`)}`;
}

function normalizeIsoTimestamp(ts: string | number | undefined, nowMs: number): string {
  let ms = nowMs;
  if (typeof ts === 'number' && Number.isFinite(ts)) ms = ts;
  else if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  // Clamp wild client clocks to [-24h, +5m] around server time.
  const minMs = nowMs - 24 * 60 * 60 * 1000;
  const maxMs = nowMs + 5 * 60 * 1000;
  if (ms < minMs || ms > maxMs) ms = nowMs;
  return new Date(ms).toISOString();
}

function short(value: unknown, max: number): string {
  return redactText(typeof value === 'string' ? value : '', max);
}

/** Normalize an event input merged with context into a canonical ITelemetryEvent. */
export function normalizeEvent(
  input: ITelemetryEventInput,
  context: ITelemetryContext = {},
  nowMs: number = Date.now(),
): ITelemetryEvent | null {
  const name = short(input.name, TELEMETRY_MAX_NAME);
  if (!name) return null;
  const kind: TTelemetryKind = input.kind && VALID_KINDS.has(input.kind) ? input.kind : 'event';
  const level: TTelemetryLevel = input.level && VALID_LEVELS.has(input.level)
    ? input.level
    : kind === 'error'
      ? 'error'
      : 'info';
  const stage: TTelemetryStage = input.stage && VALID_STAGES.has(input.stage)
    ? input.stage
    : context.stage && VALID_STAGES.has(context.stage)
      ? context.stage
      : 'worker';
  const tileBrand = short(input.tileBrand ?? context.tile?.brand, 64);
  const tileName = short(input.tileName ?? context.tile?.name, 64);
  const tileVersion = short(input.tileVersion ?? context.tile?.version, 32);
  const tileSide = short(input.tileSide ?? context.tile?.side, 24);
  const nodeId = short(input.nodeId ?? context.tile?.nodeId, 80);
  const message = short(input.message, TELEMETRY_MAX_MESSAGE);
  const fp = short(input.errorFingerprint, 48)
    || (kind === 'error' || level === 'error'
      ? errorFingerprint({ tileBrand, tileName, tileSide, errorName: name, message })
      : '');
  const statusCode = typeof input.statusCode === 'number' && Number.isFinite(input.statusCode)
    ? Math.max(0, Math.min(999, Math.trunc(input.statusCode)))
    : 0;
  const durationMs = typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
    ? Math.max(0, Math.round(input.durationMs * 100) / 100)
    : 0;

  return {
    ts: normalizeIsoTimestamp(input.ts, nowMs),
    projectId: short(input.projectId ?? context.projectId, 80),
    traceId: short(input.traceId ?? context.traceId, 64),
    ...(input.spanId ?? context.spanId ? { spanId: short(input.spanId ?? context.spanId, 32) } : {}),
    ...(input.parentSpanId ?? context.parentSpanId ? { parentSpanId: short(input.parentSpanId ?? context.parentSpanId, 32) } : {}),
    visitorHash: short(input.visitorHash ?? context.visitorHash, 64),
    kind,
    level,
    name,
    stage,
    host: short(input.host ?? context.host, 128),
    route: short(input.route ?? context.route, 160),
    pageId: short(input.pageId ?? context.pageId, 128),
    path: short(input.path ?? context.path, 512),
    tileBrand,
    tileName,
    tileVersion,
    tileSide,
    nodeId,
    statusCode,
    durationMs,
    errorFingerprint: fp,
    message,
    attrs: sanitizeAttrs(input.attrs),
  };
}
