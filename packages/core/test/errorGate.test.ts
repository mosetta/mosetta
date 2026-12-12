import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/core';
import { ErrorGate } from '../src/internal';

class PublicConflictError extends AppError {
  constructor() {
    super({
      appErrorType: 'RESOURCE_CONFLICT',
      message: 'Page revision is stale',
      status: 409,
      exposure: 'public',
      details: { expectedRev: 2 },
    });
  }
}

class InternalSecretError extends AppError {
  constructor() {
    super({
      appErrorType: 'STORAGE_FAILURE',
      message: 'Failed with secret token=abc123',
      status: 503,
      exposure: 'internal',
      retryable: true,
      details: { sql: 'SELECT * FROM secrets' },
    });
  }
}

describe('ErrorGate', () => {
  it('exposes public AppError fields cleanly', () => {
    const normalized = ErrorGate.normalize(new PublicConflictError());

    expect(normalized.isAppError).toBe(true);
    expect(normalized.payload).toEqual({
      status: 409,
      code: 'RESOURCE_CONFLICT',
      message: 'Page revision is stale',
      retryable: false,
      details: { expectedRev: 2 },
    });
  });

  it('redacts internal AppError message and details', () => {
    const normalized = ErrorGate.normalize(new InternalSecretError());

    expect(normalized.isAppError).toBe(true);
    expect(normalized.payload).toEqual({
      status: 503,
      code: 'STORAGE_FAILURE',
      message: 'Internal error',
      retryable: true,
    });
    expect(normalized.cause.message).toContain('token=abc123');
  });

  it('normalizes raw errors into 500 INTERNAL_ERROR without leaking message', () => {
    const normalized = ErrorGate.normalize(new Error('ECONNREFUSED 10.0.0.1:5432'));

    expect(normalized.isAppError).toBe(false);
    expect(normalized.payload).toEqual({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Internal error',
      retryable: false,
    });
  });

  it('wraps operations via ErrorGate.run and notifies onError', async () => {
    const onError = vi.fn();

    const ok = await ErrorGate.run(() => 42, { onError });
    expect(ok).toEqual({ ok: true, value: 42 });
    expect(onError).not.toHaveBeenCalled();

    const failed = await ErrorGate.run(() => {
      throw new PublicConflictError();
    }, { onError });

    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.status).toBe(409);
      expect(failed.error.code).toBe('RESOURCE_CONFLICT');
    }
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('builds safe JSON Responses via ErrorGate.toJsonResponse', async () => {
    const response = ErrorGate.toJsonResponse(new InternalSecretError(), {
      headers: { 'x-request-id': 'req-1' },
    });

    expect(response.status).toBe(503);
    expect(response.headers.get('x-request-id')).toBe('req-1');
    expect(await response.json()).toEqual({
      error: 'STORAGE_FAILURE',
      message: 'Internal error',
      retryable: true,
    });
  });

  it('provides ok/fail helpers for discriminated TResult values', () => {
    expect(ErrorGate.ok('done')).toEqual({ ok: true, value: 'done' });
    expect(ErrorGate.fail('BAD_INPUT')).toEqual({ ok: false, error: 'BAD_INPUT' });
  });
});
