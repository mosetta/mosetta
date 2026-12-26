// Typed AppError hierarchy for local site twin sync, cache integrity, and read-only safety guards.
import { DevRuntimeError } from '../errors';

export type TDevTwinErrorCode
  = | 'INVALID_SITE_URL'
    | 'CACHE_INTEGRITY_MISMATCH'
    | 'TWIN_SYNC_FAILED'
    | 'TWIN_AUTH_REQUIRED'
    | 'TWIN_OFFLINE_NO_CACHE'
    | 'TWIN_REMOTE_DB_FAILED'
    | 'TWIN_WRITE_BLOCKED'
    | 'TWIN_UNSAFE_PATH';

/** Raised when local site twin synchronization, SHA-256 verification, or read-only isolation fails. */
export class DevTwinError extends DevRuntimeError {
  readonly code: TDevTwinErrorCode;

  constructor(code: TDevTwinErrorCode, message: string, parentError?: Error) {
    super({
      appErrorType: 'DEV_TWIN_ERROR',
      code,
      message,
      status: code === 'TWIN_WRITE_BLOCKED' || code === 'TWIN_UNSAFE_PATH' ? 403 : 502,
      exposure: 'public',
      parentError,
      details: { code },
    });
    this.code = code;
  }
}
