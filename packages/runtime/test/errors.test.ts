import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { RuntimeError } from '../src/errors';

describe('RuntimeError', () => {
  it('extends AppError and recognizes tags cross-boundary via AppError.isAppError', () => {
    const err = RuntimeError.pageContentMissing();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toBeInstanceOf(RuntimeError);
    expect(err.name).toBe('RuntimeError');
    expect(err.exposure).toBe('internal');
    expect(err.message).toBe('[mosetta] #pageContent not found');
    expect(AppError.isAppError<RuntimeError>(err, 'RUNTIME_PAGE_CONTENT_MISSING')).toBe(true);
  });

  it('captures parentError on rootModuleFailed and handles missing root cleanly', () => {
    const cause = new Error('syntax error');
    const withCause = RuntimeError.rootModuleFailed(cause);
    expect(withCause.parentError).toBe(cause);
    expect(withCause.message).toBe('[mosetta] root module failed: syntax error');
    expect(AppError.isAppError(withCause, 'RUNTIME_ROOT_MODULE_FAILED')).toBe(true);

    const withoutCause = RuntimeError.rootModuleFailed();
    expect(withoutCause.parentError).toBeUndefined();
    expect(withoutCause.message).toBe('[mosetta] root module failed: missing from the page tree');
  });

  it('constructs rootElementMissing with expected tag and message', () => {
    const err = RuntimeError.rootElementMissing();
    expect(err.appErrorType).toBe('RUNTIME_ROOT_ELEMENT_MISSING');
    expect(err.message).toBe('[mosetta] #root not found');
  });
});
