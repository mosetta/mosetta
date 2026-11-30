const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|msi_[A-Za-z0-9._-]{8,})\b/g;

function sanitize(value: unknown, max = 300): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(SECRET_RE, '[REDACTED]').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : undefined;
}

export interface ISafeErrorDetails {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly status?: number;
  readonly statusCode?: number;
  readonly responseBody?: string;
}

/** Extract structured, secret-redacted diagnostics from an arbitrary thrown error. */
export function safeErrorOf(error: unknown): ISafeErrorDetails {
  if (!(error instanceof Error)) return { name: typeof error, message: sanitize(String(error)) ?? 'unknown error' };
  const record = error as unknown as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : undefined;
  const status = typeof record.status === 'number' ? record.status : undefined;
  const statusCode = typeof record.statusCode === 'number' ? record.statusCode : undefined;
  const responseBody = sanitize(record.responseBody);
  return {
    name: error.name || 'Error',
    message: sanitize(error.message) ?? 'error',
    ...(code ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(responseBody ? { responseBody } : {}),
  };
}

/** Emit a single-line JSON telemetry event to Workers Observability / wrangler tail. */
export function logTelemetry(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown>): void {
  const line = JSON.stringify({ tag: 'mosetta:telemetry', event, ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}
