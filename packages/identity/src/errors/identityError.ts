import { AppError } from '@mosetta/core';

export type TIdentityErrorCode = 'INVALID_CONFIG' | 'INVALID_PASS' | 'INVALID_REQUEST' | 'INVALID_ISSUANCE' | 'INVALID_SIGN_IN' | 'FORBIDDEN' | 'IDENTITY_UNAVAILABLE';

const failures: Record<TIdentityErrorCode, { status: number; message: string }> = {
  INVALID_CONFIG: { status: 500, message: 'The identity configuration is invalid' },
  INVALID_REQUEST: { status: 400, message: 'The identity request is invalid' },
  INVALID_PASS: { status: 401, message: 'The access pass is invalid or expired' },
  INVALID_ISSUANCE: { status: 400, message: 'An access pass cannot be issued for this session' },
  INVALID_SIGN_IN: { status: 401, message: 'The sign-in attempt is invalid or expired' },
  FORBIDDEN: { status: 403, message: 'The requested access is not allowed' },
  IDENTITY_UNAVAILABLE: { status: 503, message: 'The identity service is unavailable' },
};

/** Safe boundary errors never contain a bearer token, private key or untrusted parser input. */
export class IdentityError extends AppError {
  readonly status: number;

  constructor(readonly code: TIdentityErrorCode) {
    super({ appErrorType: `IDENTITY_${code}`, message: failures[code].message });
    this.status = failures[code].status;
  }

  static fromCode(code: unknown): IdentityError {
    return new IdentityError(typeof code === 'string' && Object.hasOwn(failures, code) ? code as TIdentityErrorCode : 'IDENTITY_UNAVAILABLE');
  }
}

/** Public client error for project invitation HTTP responses and malformed payloads. */
export class IdentityInvitationError extends AppError {
  constructor(message: string, status = 502) {
    super({ appErrorType: 'IDENTITY_INVITATION_ERROR', message, status, exposure: 'public' });
  }
}
