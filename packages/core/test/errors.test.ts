import { describe, expect, it } from 'vitest';
import { AppError, Errors } from '../src/core';
import { PageNotFoundError, UnexpectedVariantError } from '../src/internal';

class SamplePublicError extends AppError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'SAMPLE_PUBLIC',
      message,
      status: 422,
      exposure: 'public',
      retryable: true,
      details: { field: 'slug' },
      parentError,
    });
  }
}

describe('Errors & AppError', () => {
  it('returns Error instances as-is (subclasses included)', () => {
    const original = new TypeError('boom');

    expect(Errors.toError(original)).toBe(original);
  });

  it('wraps a thrown string into an Error with that message', () => {
    const error = Errors.toError('plain failure');

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('plain failure');
  });

  it('serializes thrown data shapes into the message', () => {
    expect(Errors.toError({ code: 42 }).message).toBe('{"code":42}');
    expect(Errors.toError(undefined).message).toBe('undefined');
  });

  it('survives circular structures instead of crashing', () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;

    expect(Errors.toError(circular).message).toBe('[object Object]');
  });

  it('recognizes AppError instances cross-version via appErrorType tag', () => {
    const err = new SamplePublicError('bad slug');

    expect(err.name).toBe('SamplePublicError');
    expect(err.status).toBe(422);
    expect(err.exposure).toBe('public');
    expect(err.retryable).toBe(true);
    expect(err.details).toEqual({ field: 'slug' });
    expect(AppError.isAnyAppError(err)).toBe(true);
    expect(AppError.isAppError<SamplePublicError>(err, 'SAMPLE_PUBLIC')).toBe(true);
    expect(AppError.isAppError(err, 'OTHER')).toBe(false);
    expect(err.isMe({ appErrorType: 'SAMPLE_PUBLIC' })).toBe(true);
    expect(AppError.isAnyAppError(new Error('raw'))).toBe(false);
    expect(AppError.isAnyAppError(null)).toBe(false);
  });

  it('walks causal chains through parentError and standard cause without looping', () => {
    const root = new Error('disk full');
    const mid = new PageNotFoundError('/missing', root);
    const top = new SamplePublicError('wrapper', mid);

    expect(Errors.chain(top)).toEqual([top, mid, root]);

    const stdCause = new Error('outer', { cause: root });
    expect(Errors.chain(stdCause)).toEqual([stdCause, root]);
    expect(Errors.chain('not-an-error')).toEqual([]);
  });

  it('throws UnexpectedVariantError from Errors.assertNever', () => {
    const unknownValue = 'ghost' as never;
    let caught: unknown;
    try {
      Errors.assertNever(unknownValue, 'status');
    } catch (error) {
      caught = error;
    }
    expect(AppError.isAppError<UnexpectedVariantError>(caught, 'UNEXPECTED_VARIANT')).toBe(true);
    if (AppError.isAppError<UnexpectedVariantError>(caught, 'UNEXPECTED_VARIANT')) {
      expect(caught.status).toBe(500);
      expect(caught.exposure).toBe('internal');
      expect(caught.value).toBe('ghost');
    }
  });
});
