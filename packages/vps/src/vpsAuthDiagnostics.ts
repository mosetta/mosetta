import { AppError, Errors } from '@mosetta/core';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';

const SAFE_TOKEN_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SEGMENT_RE = /^[0-9a-f]{16,}$/i;
const SENSITIVE_PATH_PREFIXES = new Set(['invite', 'invitations', 'token', 'tokens', 'sessions', 'callback']);
const MAX_SAFE_PATH_LEN = 128;

export interface IVpsAuthUnavailableLog {
  readonly event: 'vps.auth.unavailable';
  readonly status: number;
  readonly code: string;
  readonly method: string;
  readonly path: string;
  readonly nodeId: string;
  readonly errorName: string;
  readonly errorCode?: string;
  readonly errorStatus?: number;
  readonly causeName?: string;
  readonly causeCode?: string;
  readonly causeStatus?: number;
}

export interface IBuildAuthUnavailableLogOptions {
  readonly request: Request;
  readonly nodeId?: string;
  readonly error: Error | null;
  readonly fallbackErrorName?: string;
}

interface ISafeErrorMeta {
  readonly name: string;
  readonly code?: string;
  readonly status?: number;
}

function sanitizeToken(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_TOKEN_RE.test(trimmed) ? trimmed : undefined;
}

function shouldRedactSegment(segment: string, previousSegment: string): boolean {
  if (SENSITIVE_PATH_PREFIXES.has(previousSegment.toLowerCase()) && segment !== 'oidc') return true;
  if (segment.length >= 24) return true;
  if (UUID_SEGMENT_RE.test(segment) || HEX_SEGMENT_RE.test(segment)) return true;
  return /[=+%@]/.test(segment);
}

/** Strips query/hash and redacts token-like or high-entropy path segments before logging. */
export function sanitizeAuthPath(rawUrl: string): string {
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    // safe: malformed request URL never reaches logs raw
    return '/[invalid-url]';
  }
  const segments = pathname.split('/');
  const sanitized = segments.map((segment, index) => {
    if (!segment) return '';
    const previous = index > 0 ? (segments[index - 1] ?? '') : '';
    return shouldRedactSegment(segment, previous) ? '[redacted]' : segment;
  });
  const joined = sanitized.join('/') || '/';
  return joined.length > MAX_SAFE_PATH_LEN ? `${joined.slice(0, MAX_SAFE_PATH_LEN)}...` : joined;
}

function extractSafeErrorMeta(error: Error): ISafeErrorMeta {
  const name = sanitizeToken(error.name) ?? 'Error';
  const rawCode = 'code' in error ? sanitizeToken((error as { readonly code?: unknown }).code) : undefined;
  const appType = AppError.isAnyAppError(error) ? sanitizeToken(error.appErrorType) : undefined;
  const rawStatus = 'status' in error ? (error as { readonly status?: unknown }).status : undefined;
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
    ? rawStatus
    : undefined;
  return {
    name,
    ...(rawCode ?? appType ? { code: rawCode ?? appType } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

function unwrapParentError(error: Error): Error | null {
  if (AppError.isAnyAppError(error) && error.parentError instanceof Error) {
    return error.parentError;
  }
  if ('cause' in error && error.cause instanceof Error) {
    return error.cause;
  }
  return null;
}

/** Builds a secret-free, PII-free structured diagnostic record for unexpected 503 IDENTITY_UNAVAILABLE responses. */
export function buildAuthUnavailableLog(options: IBuildAuthUnavailableLogOptions): IVpsAuthUnavailableLog {
  const { request, nodeId, error, fallbackErrorName } = options;
  const primary = error ? extractSafeErrorMeta(error) : { name: fallbackErrorName ?? 'IdentityUnavailable' };
  const parent = error ? unwrapParentError(error) : null;
  const cause = parent ? extractSafeErrorMeta(parent) : null;
  return {
    event: 'vps.auth.unavailable',
    status: 503,
    code: 'IDENTITY_UNAVAILABLE',
    method: sanitizeToken(request.method) ?? 'UNKNOWN',
    path: sanitizeAuthPath(request.url),
    nodeId: nodeId ?? 'unknown',
    errorName: primary.name,
    ...(primary.code ? { errorCode: primary.code } : {}),
    ...(primary.status !== undefined ? { errorStatus: primary.status } : {}),
    ...(cause ? { causeName: cause.name } : {}),
    ...(cause?.code ? { causeCode: cause.code } : {}),
    ...(cause?.status !== undefined ? { causeStatus: cause.status } : {}),
  };
}

/** Default structured JSON emitter for VpsAuthRouter 503 diagnostics. */
export function emitAuthUnavailableLog(entry: IVpsAuthUnavailableLog): void {
  console.error(JSON.stringify(entry));
}

/** Checks whether a 503 HTTP response carries the `IDENTITY_UNAVAILABLE` error code without consuming the body. */
export async function isIdentityUnavailableResponse(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  try {
    const body = await response.clone().json() as { readonly error?: { readonly code?: unknown } };
    return body?.error?.code === 'IDENTITY_UNAVAILABLE';
  } catch {
    // safe: non-JSON 503 responses are still treated as unexpected unavailable failures
    return true;
  }
}

/**
 * Wraps an `ISqlDatabase` for a single request to record any thrown SQL/Hrana error before
 * `AuthServiceHttp` converts it into a generic 503 response, while unwrapping statements for `batch()`.
 */
export function observeAuthDatabase(db: ISqlDatabase, onError: (error: Error) => void): ISqlDatabase {
  const rawStatements = new WeakMap<ISqlStatement, ISqlStatement>();
  function wrapStatement(stmt: ISqlStatement): ISqlStatement {
    const wrapped: ISqlStatement = {
      bind: (...values) => wrapStatement(stmt.bind(...values)),
      first: async <T = Record<string, unknown>>(): Promise<T | null> => {
        try {
          return await stmt.first<T>();
        } catch (error) {
          onError(Errors.toError(error));
          throw error;
        }
      },
      all: async <T = Record<string, unknown>>(): Promise<{ results: T[] }> => {
        try {
          return await stmt.all<T>();
        } catch (error) {
          onError(Errors.toError(error));
          throw error;
        }
      },
      run: async (): Promise<{ meta: { changes?: number } }> => {
        try {
          return await stmt.run();
        } catch (error) {
          onError(Errors.toError(error));
          throw error;
        }
      },
    };
    rawStatements.set(wrapped, stmt);
    return wrapped;
  }
  return {
    prepare: (sql) => wrapStatement(db.prepare(sql)),
    batch: async (statements) => {
      try {
        return await db.batch(statements.map((stmt) => rawStatements.get(stmt) ?? stmt));
      } catch (error) {
        onError(Errors.toError(error));
        throw error;
      }
    },
  };
}
