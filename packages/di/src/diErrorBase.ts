import type { TConstructable } from './constructable';
import type { Scope } from './scope';
import type { TAnyDiToken } from './tokens';

export type TDiErrorExposure = 'public' | 'internal';

export interface IDiErrorOptions {
  readonly appErrorType: string;
  readonly message: string;
  readonly parentError?: Error;
  readonly status?: number;
  readonly exposure?: TDiErrorExposure;
  readonly publicMessage?: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface IDiResolutionStep {
  readonly token: TAnyDiToken;
  readonly tokenName: string;
  readonly source: string;
  readonly scopeName: string;
}

export function formatResolutionStack(
  stack: readonly IDiResolutionStep[] | undefined,
  leafToken?: string,
): string {
  if (!stack || stack.length === 0) {
    return '';
  }

  const parts = stack.map((step) => `${step.tokenName} (${step.source})`);

  if (leafToken) {
    parts.push(leafToken);
  }

  return `\n\tResolution stack: ${parts.join(' -> ')}`;
}

export function formatCyclePath(cycle: readonly IDiResolutionStep[]): string {
  return cycle.map((step) => `${step.tokenName} (${step.source})`).join(' -> ');
}

export function readScopeNameSafe(scopeType: TConstructable<Scope>): string {
  const getter = Object.getOwnPropertyDescriptor(scopeType.prototype, 'scopeName')?.get;

  return getter ? String(getter.call({})) : scopeType.name;
}

/**
 * Zero-dependency base error class for `@mosetta/di`.
 * Carries `appErrorType` and boundary fields matching Mosetta's cross-realm error tag contract
 * so `AppError.isAppError(error, 'DI_*')` matches without depending on `@mosetta/core`.
 */
export abstract class DiError extends Error {
  readonly appErrorType: string;

  readonly message: string;

  readonly parentError?: Error;

  readonly status?: number;

  readonly exposure: TDiErrorExposure;

  readonly publicMessage?: string;

  readonly retryable?: boolean;

  readonly details?: Readonly<Record<string, unknown>>;

  static isAnyDiError(error: unknown): error is DiError {
    return Boolean(
      error
      && typeof error === 'object'
      && 'appErrorType' in error
      && typeof (error as { readonly appErrorType?: unknown }).appErrorType === 'string'
      && (error as { readonly appErrorType: string }).appErrorType.length > 0,
    );
  }

  static isDiError<T extends DiError>(error: unknown, type: T['appErrorType']): error is T {
    return DiError.isAnyDiError(error) && error.appErrorType === type;
  }

  protected constructor(options: IDiErrorOptions) {
    super(`[${options.appErrorType}] ${options.message}`);

    this.name = new.target.name;
    this.appErrorType = options.appErrorType;
    this.message = options.message;
    this.parentError = options.parentError;
    this.status = options.status;
    this.exposure = options.exposure ?? 'internal';
    this.publicMessage = options.publicMessage;
    this.retryable = options.retryable;
    this.details = options.details;
  }

  isMe(error: unknown): error is this {
    return DiError.isDiError(error, this.appErrorType);
  }
}
