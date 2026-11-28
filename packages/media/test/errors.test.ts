import { AppError } from '@mosetta/core';
import { IdentityError } from '@mosetta/identity';
import { describe, expect, it } from 'vitest';
import {
  MediaAuthError,
  MediaConfigError,
  MediaError,
  MediaErrorMapper,
  MediaIntegrityError,
  MediaRequestError,
  MediaUnavailableError,
} from '../src/media';

class ForeignPublicBoundaryError extends AppError {
  readonly code = 'INVALID_REQUEST' as const;

  constructor() {
    super({
      appErrorType: 'FOREIGN_REQUEST_ERROR',
      message: 'Bad foreign range',
      status: 400,
      exposure: 'public',
    });
  }
}

class ForeignInternalBoundaryError extends AppError {
  readonly code = 'INVALID_CONFIG' as const;

  constructor() {
    super({
      appErrorType: 'FOREIGN_CONFIG_ERROR',
      message: 'secret bucket details should never leak',
      status: 500,
      exposure: 'internal',
      publicMessage: 'Storage configuration failed',
    });
  }
}

class ForeignUnmappedAppError extends AppError {
  constructor() {
    super({
      appErrorType: 'UNRELATED_ERROR',
      message: 'internal details',
      status: 418,
      exposure: 'public',
    });
  }
}

describe('MediaError hierarchy & MediaErrorMapper', () => {
  it('constructs MediaConfigError with AppError metadata and internal exposure', () => {
    const cause = new Error('missing profile');
    const error = new MediaConfigError('Broken media config', {
      details: { field: 'endpoint' },
      parentError: cause,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(MediaError);
    expect(AppError.isAppError<MediaConfigError>(error, 'MEDIA_CONFIG_ERROR')).toBe(true);
    expect(error.code).toBe('INVALID_CONFIG');
    expect(error.status).toBe(500);
    expect(error.exposure).toBe('internal');
    expect(error.parentError).toBe(cause);
    expect(error.details).toEqual({ field: 'endpoint' });

    const mapped = MediaErrorMapper.toBoundary(error);
    expect(mapped).toEqual({
      status: 500,
      code: 'INVALID_CONFIG',
      message: 'The media configuration is invalid',
    });
  });

  it('constructs MediaRequestError with 400 status and public exposure', () => {
    const error = new MediaRequestError('Invalid range header', {
      publicMessage: 'Bad range',
    });
    expect(error).toBeInstanceOf(MediaError);
    expect(AppError.isAppError<MediaRequestError>(error, 'MEDIA_REQUEST_ERROR')).toBe(true);
    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.status).toBe(400);
    expect(error.exposure).toBe('public');
    expect(MediaErrorMapper.toBoundary(error)).toEqual({
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Bad range',
    });
  });

  it('constructs MediaAuthError for invalidPass (401) and forbidden (403)', () => {
    const invalidPass = MediaAuthError.invalidPass('Token expired');
    expect(invalidPass.code).toBe('INVALID_PASS');
    expect(invalidPass.status).toBe(401);
    expect(MediaErrorMapper.isForbidden(invalidPass)).toBe(false);
    expect(MediaErrorMapper.toBoundary(invalidPass)).toEqual({
      status: 401,
      code: 'INVALID_PASS',
      message: 'The access pass is invalid or expired',
    });

    const forbidden = MediaAuthError.forbidden('Scope denied');
    expect(forbidden.code).toBe('FORBIDDEN');
    expect(forbidden.status).toBe(403);
    expect(MediaErrorMapper.isForbidden(forbidden)).toBe(true);
    expect(MediaErrorMapper.toBoundary(forbidden)).toEqual({
      status: 403,
      code: 'FORBIDDEN',
      message: 'The requested media access is not allowed',
    });
  });

  it('constructs MediaIntegrityError for both FORBIDDEN and IDENTITY_UNAVAILABLE modes', () => {
    const forbidden = new MediaIntegrityError('Digest mismatch');
    expect(forbidden.code).toBe('FORBIDDEN');
    expect(forbidden.status).toBe(403);
    expect(forbidden.exposure).toBe('public');
    expect(MediaErrorMapper.isForbidden(forbidden)).toBe(true);

    const unavailable = new MediaIntegrityError('Corrupted store', { code: 'IDENTITY_UNAVAILABLE' });
    expect(unavailable.code).toBe('IDENTITY_UNAVAILABLE');
    expect(unavailable.status).toBe(503);
    expect(unavailable.exposure).toBe('internal');
    expect(MediaErrorMapper.isForbidden(unavailable)).toBe(false);
    expect(MediaErrorMapper.toBoundary(unavailable)).toEqual({
      status: 503,
      code: 'IDENTITY_UNAVAILABLE',
      message: 'Media integrity verification failed',
    });
  });

  it('constructs retryable MediaUnavailableError and maps IdentityError, foreign AppError, and unknown values safely', () => {
    const unavailable = new MediaUnavailableError('Catalogue drifted');
    expect(unavailable.retryable).toBe(true);
    expect(unavailable.status).toBe(503);
    expect(MediaErrorMapper.toBoundary(unavailable)).toEqual({
      status: 503,
      code: 'IDENTITY_UNAVAILABLE',
      message: 'The media service is unavailable',
    });

    const identity = new IdentityError('FORBIDDEN');
    expect(MediaErrorMapper.isForbidden(identity)).toBe(true);
    expect(MediaErrorMapper.toBoundary(identity)).toEqual({
      status: 403,
      code: 'FORBIDDEN',
      message: identity.message,
    });

    expect(MediaErrorMapper.toBoundary(new ForeignPublicBoundaryError())).toEqual({
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'Bad foreign range',
    });
    expect(MediaErrorMapper.toBoundary(new ForeignInternalBoundaryError())).toEqual({
      status: 500,
      code: 'INVALID_CONFIG',
      message: 'Storage configuration failed',
    });
    expect(MediaErrorMapper.toBoundary(new ForeignUnmappedAppError())).toEqual({
      status: 503,
      code: 'IDENTITY_UNAVAILABLE',
      message: 'The identity service is unavailable',
    });
    expect(MediaErrorMapper.toBoundary(new Error('raw database error'))).toEqual({
      status: 503,
      code: 'IDENTITY_UNAVAILABLE',
      message: 'The identity service is unavailable',
    });
    expect(MediaErrorMapper.toBoundary('non-error')).toEqual({
      status: 503,
      code: 'IDENTITY_UNAVAILABLE',
      message: 'The identity service is unavailable',
    });
  });
});
