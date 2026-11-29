import { AppError } from '@mosetta/core';
import type { IAppErrorOptions } from '@mosetta/core';
import type { IStoreConnector, TStoreOp } from './model';

export interface IStoreErrorOptions extends Omit<IAppErrorOptions, 'appErrorType'> {
  readonly appErrorType?: string;
}

/** Base application error for @mosetta/stores operations, capabilities, and signing. */
export class StoreError extends AppError {
  constructor(message: string, options: Omit<IStoreErrorOptions, 'message'> = {}) {
    super({
      ...options,
      appErrorType: options.appErrorType ?? 'STORE_ERROR',
      message,
    });
  }
}

/** An operation the provider does not have was requested — a selection error, not a network one. */
export class StoreOpError extends StoreError {
  readonly provider: IStoreConnector;

  readonly op: TStoreOp;

  constructor(provider: IStoreConnector, op: TStoreOp) {
    super(
      `provider "${provider.name}" (${provider.store}, ${provider.connector.transport}) does not support "${op}"`,
      { appErrorType: 'STORE_OP_UNSUPPORTED', status: 400, exposure: 'internal' },
    );
    this.provider = provider;
    this.op = op;
  }
}

/** A request the capability refuses — the key is not a plain store key, or the mode forbids it. */
export class CapabilityError extends StoreError {
  constructor(message: string, parentError?: Error) {
    super(message, {
      appErrorType: 'STORE_CAPABILITY_DENIED',
      status: 403,
      exposure: 'internal',
      parentError,
    });
  }
}

/** Raised when listing a store prefix fails with a non-OK HTTP status. */
export class StoreListError extends StoreError {
  readonly providerName: string;

  readonly prefix: string;

  readonly httpStatus: number;

  constructor(providerName: string, prefix: string, httpStatus: number) {
    super(`provider "${providerName}": list ${prefix} failed (${httpStatus})`, {
      appErrorType: 'STORE_LIST_FAILED',
      status: 502,
      exposure: 'internal',
    });
    this.providerName = providerName;
    this.prefix = prefix;
    this.httpStatus = httpStatus;
  }
}

/** Raised when a capability connector is invoked without its granted host RPC stub. */
export class StoreCapabilityNotGrantedError extends StoreError {
  readonly providerName: string;

  readonly binding: string;

  constructor(providerName: string, binding: string) {
    super(`provider "${providerName}": capability "${binding}" was not granted`, {
      appErrorType: 'STORE_CAPABILITY_NOT_GRANTED',
      status: 500,
      exposure: 'internal',
    });
    this.providerName = providerName;
    this.binding = binding;
  }
}

/** Raised when presign parameters (such as expiry bounds) are invalid. */
export class StorePresignError extends StoreError {
  constructor(expiresSeconds: number, maxSeconds: number) {
    super(`presign: expiry ${expiresSeconds}s is outside 1…${maxSeconds}s`, {
      appErrorType: 'STORE_PRESIGN_INVALID',
      status: 400,
      exposure: 'internal',
    });
  }
}
