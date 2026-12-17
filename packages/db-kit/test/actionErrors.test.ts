import { CallerFetchError } from '@mosetta/server-action/core';
import { describe, expect, it } from 'vitest';
import { ActionErrors, withStoreErrors } from '../src/db-kit';

describe('ActionErrors', () => {
  it('constructs typed CallerFetchError instances with exact HTTP statuses', () => {
    const cases = [
      { err: ActionErrors.badRequest('BAD_INPUT', 'Invalid payload.'), status: 400, code: 'BAD_INPUT' },
      { err: ActionErrors.forbidden('NO_ACCESS', 'Forbidden.'), status: 403, code: 'NO_ACCESS' },
      { err: ActionErrors.notFound('ITEM_MISSING', 'Not found.'), status: 404, code: 'ITEM_MISSING' },
      { err: ActionErrors.conflict('REV_CONFLICT', 'Stale revision.'), status: 409, code: 'REV_CONFLICT' },
      { err: ActionErrors.preconditionFailed('ETAG_MISMATCH', 'Precondition failed.'), status: 412, code: 'ETAG_MISMATCH' },
      { err: ActionErrors.unavailable('DB_DOWN', 'Database unavailable.'), status: 503, code: 'DB_DOWN' },
    ];
    for (const item of cases) {
      expect(item.err).toBeInstanceOf(CallerFetchError);
      expect(item.err.status).toBe(item.status);
      expect(item.err.code).toBe(item.code);
    }
  });
});

describe('withStoreErrors', () => {
  it('returns the resolved value when the operation succeeds', async () => {
    const result = await withStoreErrors('STORE_DOWN', 'Unavailable.', () => Promise.resolve(42));
    expect(result).toBe(42);
  });

  it('rethrows an existing CallerFetchError without altering status or code', async () => {
    const original = ActionErrors.conflict('ALREADY_EXISTS', 'Already exists.');
    await expect(
      withStoreErrors('STORE_DOWN', 'Unavailable.', () => Promise.reject(original)),
    ).rejects.toBe(original);
  });

  it('wraps unexpected storage errors in a 503 CallerFetchError', async () => {
    await expect(
      withStoreErrors('STORE_DOWN', 'Store unavailable.', () => Promise.reject(new Error('SQLITE_BUSY'))),
    ).rejects.toMatchObject({
      status: 503,
      code: 'STORE_DOWN',
      message: 'Store unavailable.',
    });
  });
});
