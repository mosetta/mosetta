// Structured error extraction for ServerActions and HTTP calls (409/412 conflicts + traceId).

export interface IActionCacheInvalidator {
  invalidateTags(tags: readonly string[]): void;
  clear?(): void;
}

export interface IActionMutationError {
  readonly code: string;
  readonly message: string;
  readonly status?: number;
  readonly traceId?: string;
  readonly issues?: readonly unknown[];
  readonly isConflict: boolean;
  readonly currentRevision?: number;
  readonly cause?: unknown;
}

interface IErrorLike {
  readonly code?: unknown;
  readonly appErrorType?: unknown;
  readonly message?: unknown;
  readonly publicMessage?: unknown;
  readonly status?: unknown;
  readonly statusCode?: unknown;
  readonly traceId?: unknown;
  readonly issues?: unknown;
  readonly currentRevision?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly headers?: { get?(name: string): string | null };
}

const CONFLICT_CODES = new Set([
  'CONFLICT',
  'REVISION_CONFLICT',
  'PRECONDITION_FAILED',
  'STALE_REVISION',
  'OPTIMISTIC_LOCK_CONFLICT',
  'SERVER_ACTION_HTTP_409',
  'SERVER_ACTION_HTTP_412',
  'HTTP_409',
  'HTTP_412',
]);

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractStatus(obj: IErrorLike): number | undefined {
  const direct = readFiniteNumber(obj.status) ?? readFiniteNumber(obj.statusCode);
  if (direct !== undefined) return direct;
  const fromDetails = readFiniteNumber(obj.details?.status) ?? readFiniteNumber(obj.details?.statusCode);
  if (fromDetails !== undefined) return fromDetails;
  const code = readNonEmptyString(obj.code);
  const httpMatch = code?.match(/(?:^|_)HTTP_(4\d\d|5\d\d)$/);
  return httpMatch ? Number(httpMatch[1]) : undefined;
}

/** Extracts an optional correlation traceId from an error, ServerAction refusal, or details payload. */
export function extractTraceId(caught: unknown): string | undefined {
  if (!caught || typeof caught !== 'object') return undefined;
  const obj = caught as IErrorLike;
  return readNonEmptyString(obj.traceId)
    ?? readNonEmptyString(obj.details?.traceId)
    ?? readNonEmptyString(obj.headers?.get?.('x-mosetta-trace-id'));
}

/** Returns true when a status code or error code represents an optimistic-concurrency conflict (409 or 412). */
export function isConflictError(status: number | undefined, code: string): boolean {
  if (status === 409 || status === 412) return true;
  return CONFLICT_CODES.has(code.toUpperCase());
}

function extractRevision(obj: IErrorLike): number | undefined {
  return readFiniteNumber(obj.currentRevision)
    ?? readFiniteNumber(obj.details?.currentRevision)
    ?? readFiniteNumber(obj.details?.revision);
}

function extractCode(obj: IErrorLike, status: number | undefined): string {
  return readNonEmptyString(obj.code)
    ?? readNonEmptyString(obj.details?.code)
    ?? readNonEmptyString(obj.appErrorType)
    ?? (status ? `HTTP_${status}` : 'ACTION_FAILED');
}

function extractIssues(obj: IErrorLike): readonly unknown[] | undefined {
  if (Array.isArray(obj.issues)) return obj.issues as readonly unknown[];
  if (Array.isArray(obj.details?.issues)) return obj.details.issues as readonly unknown[];
  return undefined;
}

/** Normalizes any thrown error (ServerActionCallError, AppError, HTTP error, Error) into a structured state object. */
export function extractActionError(caught: unknown): IActionMutationError {
  if (!caught || typeof caught !== 'object') {
    const message = typeof caught === 'string' && caught.trim() ? caught.trim() : 'Request failed';
    return { code: 'ACTION_FAILED', message, isConflict: false, cause: caught };
  }
  const obj = caught as IErrorLike;
  const status = extractStatus(obj);
  const code = extractCode(obj, status);
  const message = readNonEmptyString(obj.publicMessage) ?? readNonEmptyString(obj.message) ?? code;
  const traceId = extractTraceId(caught);
  const issues = extractIssues(obj);
  const currentRevision = extractRevision(obj);
  return {
    code,
    message,
    ...(status !== undefined ? { status } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(issues !== undefined ? { issues } : {}),
    ...(currentRevision !== undefined ? { currentRevision } : {}),
    isConflict: isConflictError(status, code),
    cause: caught,
  };
}
