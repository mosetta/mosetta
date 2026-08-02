// Errors.toError is the single coercion point for unknown values caught in catch blocks:
// Error passes through, everything else becomes an Error.
import { describe, expect, it } from 'vitest';
import { Errors } from '@distrojs/core';

describe('Errors.toError', () => {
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
});
