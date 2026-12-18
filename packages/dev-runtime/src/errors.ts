import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';

export type TIntersectionLimitCode
  = | 'DISALLOWED_IMPORT'
    | 'DISALLOWED_PROCESS_ENV'
    | 'DISALLOWED_RUNTIME_WASM'
    | 'CPU_LIMIT_EXCEEDED'
    | 'WALL_TIMEOUT'
    | 'SUBREQUEST_LIMIT_EXCEEDED'
    | 'MEMORY_LIMIT_EXCEEDED'
    | 'BLOCKED_INTERNAL_FETCH';

export interface IIntersectionLimits {
  readonly maxMemoryMb: number;
  readonly maxCpuMs: number;
  readonly maxWallMs: number;
  readonly maxSubrequests: number;
  readonly allowedNodeBuiltins: readonly string[];
  readonly allowedFetchOrigins: readonly string[];
  readonly enforceSsrf: boolean;
  readonly enforceProcessEnv: boolean;
}

export interface IDevRuntimeErrorOptions extends IAppErrorOptions {
  readonly code: string;
}

/** Base error class for `@mosetta/dev-runtime` failures. */
export abstract class DevRuntimeError extends AppError {
  readonly code: string;

  protected constructor(options: IDevRuntimeErrorOptions) {
    super(options);
    this.code = options.code;
  }
}

/**
 * Error raised when a dev-runtime isolate violates a strict Cloudflare Workers ∩ VPS
 * (`supabase/edge-runtime`) intersection limit.
 */
export class IntersectionLimitError extends DevRuntimeError {
  override readonly code: TIntersectionLimitCode;

  override readonly status: number;

  override readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: TIntersectionLimitCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    const status = code === 'WALL_TIMEOUT' ? 504 : 500;
    super({
      appErrorType: `DEV_RUNTIME_LIMIT_${code}`,
      code,
      message,
      status,
      exposure: 'public',
      details,
    });
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** Error raised by managed-local content operations and route guards. */
export class DevContentFailure extends DevRuntimeError {
  override readonly status: number;

  override readonly code: string;

  constructor(status: number, code: string) {
    super({
      appErrorType: 'DEV_CONTENT_FAILURE',
      code,
      message: code,
      status,
      exposure: 'public',
    });
    this.status = status;
    this.code = code;
  }
}

/** Error raised by managed-local project memory operations. */
export class DevProjectMemoryFailure extends DevRuntimeError {
  override readonly status: number;

  override readonly code: string;

  constructor(status: number, code: string) {
    super({
      appErrorType: 'DEV_PROJECT_MEMORY_FAILURE',
      code,
      message: code,
      status,
      exposure: 'public',
    });
    this.status = status;
    this.code = code;
  }
}

export type TDevSecretsErrorCode
  = | 'INVALID_SECRET_NAME'
    | 'SECRETS_READ_FAILED'
    | 'SECRETS_INVALID_JSON';

/** Error raised when reading or validating local `.mosetta/secrets.json`. */
export class DevSecretsError extends DevRuntimeError {
  override readonly code: TDevSecretsErrorCode;

  constructor(code: TDevSecretsErrorCode, message: string, parentError?: Error) {
    super({
      appErrorType: `DEV_SECRETS_${code}`,
      code,
      message,
      status: code === 'INVALID_SECRET_NAME' ? 400 : 500,
      exposure: 'internal',
      parentError,
    });
    this.code = code;
  }
}

export type TDevSqlErrorCode
  = | 'INVALID_SQL_PARAM'
    | 'DATABASE_DELETE_FAILED'
    | 'SQL_NO_ROWS'
    | 'LOCAL_DATABASE_INVENTORY_REQUIRED'
    | 'SQL_EXECUTION_FAILED';

/** Error raised by local `node:sqlite` storage and database adapters. */
export class DevSqlError extends DevRuntimeError {
  override readonly code: TDevSqlErrorCode;

  constructor(code: TDevSqlErrorCode, message: string, parentError?: Error) {
    super({
      appErrorType: `DEV_SQL_${code}`,
      code,
      message,
      status: code === 'INVALID_SQL_PARAM' ? 400 : 500,
      exposure: 'internal',
      parentError,
    });
    this.code = code;
  }
}

export type TDevIsolateErrorCode
  = | 'ISOLATE_DISPOSED'
    | 'ISOLATE_MODULE_INVALID'
    | 'ISOLATE_EXITED'
    | 'ISOLATE_TERMINATED'
    | 'ISOLATE_CAPABILITY_ERROR'
    | 'ISOLATE_WORKER_ERROR';

export interface IDevIsolateErrorOptions {
  readonly name?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly parentError?: Error;
}

/** Error raised by `NodeWorkerLoader` lifecycle or capability RPC failures. */
export class DevIsolateError extends DevRuntimeError {
  override readonly code: TDevIsolateErrorCode;

  constructor(code: TDevIsolateErrorCode, message: string, options?: IDevIsolateErrorOptions) {
    super({
      appErrorType: `DEV_ISOLATE_${code}`,
      code,
      message,
      status: 500,
      exposure: 'internal',
      details: options?.details,
      parentError: options?.parentError,
    });
    this.code = code;
    if (options?.name) {
      this.name = options.name;
    }
  }
}

export type TDevServerConfigErrorCode
  = | 'INVALID_CONTENT_PROFILE'
    | 'MISSING_STATIC_SOURCE'
    | 'PORT_BIND_FAILED';

/** Error raised when the local dev runtime or HTTP server configuration is invalid. */
export class DevServerConfigError extends DevRuntimeError {
  override readonly code: TDevServerConfigErrorCode;

  constructor(code: TDevServerConfigErrorCode, message: string) {
    super({
      appErrorType: `DEV_SERVER_${code}`,
      code,
      message,
      status: 500,
      exposure: 'internal',
    });
    this.code = code;
  }
}
