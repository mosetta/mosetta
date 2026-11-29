import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { ReactBindingError, ServerActionCallError } from '../src/errors';

describe('ReactBindingError and ServerActionCallError', () => {
  it('ReactBindingError extends AppError with internal default exposure and metadata', () => {
    const cause = new Error('boom');
    const err = new ReactBindingError({
      appErrorType: 'REACT_TILE_NOT_FOUND',
      message: 'Cannot find module [x]',
      parentError: cause,
      status: 404,
      details: { reference: 'x' },
    });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toBeInstanceOf(ReactBindingError);
    expect(err.name).toBe('ReactBindingError');
    expect(err.appErrorType).toBe('REACT_TILE_NOT_FOUND');
    expect(err.exposure).toBe('internal');
    expect(err.status).toBe(404);
    expect(err.parentError).toBe(cause);
    expect(err.details).toEqual({ reference: 'x' });
    expect(AppError.isAppError<ReactBindingError>(err, 'REACT_TILE_NOT_FOUND')).toBe(true);
  });

  it('ServerActionCallError extends ReactBindingError and preserves code, message, and issues', () => {
    const issues = [{ path: ['email'], message: 'invalid' }];
    const withMsg = new ServerActionCallError('VALIDATION_FAILED', 'Invalid email', issues);

    expect(withMsg).toBeInstanceOf(Error);
    expect(withMsg).toBeInstanceOf(AppError);
    expect(withMsg).toBeInstanceOf(ReactBindingError);
    expect(withMsg).toBeInstanceOf(ServerActionCallError);
    expect(withMsg.name).toBe('ServerActionCallError');
    expect(withMsg.code).toBe('VALIDATION_FAILED');
    expect(withMsg.message).toBe('Invalid email');
    expect(withMsg.issues).toEqual(issues);
    expect(withMsg.exposure).toBe('public');
    expect(AppError.isAppError<ServerActionCallError>(withMsg, 'REACT_SERVER_ACTION_CALL')).toBe(true);

    const codeOnly = new ServerActionCallError('FORBIDDEN');
    expect(codeOnly.code).toBe('FORBIDDEN');
    expect(codeOnly.message).toBe('FORBIDDEN');
    expect(codeOnly.issues).toBeUndefined();
  });
});
