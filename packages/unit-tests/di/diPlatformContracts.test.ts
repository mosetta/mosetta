import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import {
  DiContainer,
  DiInvalidTokenNameError,
  DiTokenNotFoundError,
  GlobalScope,
  SingleDiToken,
} from '@mosetta/di';
import { findDiTokenViolations } from '../../../tools/lint/checkDiTokens.mjs';

describe('DI cross-package contracts (AppError & checkDiTokens)', () => {
  it('zero-dep DiError subclasses satisfy AppError.isAnyAppError, AppError.isAppError, and ErrorGate', () => {
    const container = new DiContainer();
    const token = new SingleDiToken<string>('@mosetta/unit-tests/missing');

    let caught: unknown;
    try {
      container.getByToken(token, GlobalScope.singleton());
    } catch (err) {
      caught = err;
    }

    expect(AppError.isAnyAppError(caught)).toBe(true);
    expect(AppError.isAppError<DiTokenNotFoundError>(caught, 'DI_TOKEN_NOT_FOUND')).toBe(true);

    const normalized = ErrorGate.normalize(caught);
    expect(normalized.isAppError).toBe(true);
    expect(normalized.payload.status).toBe(500);
    expect(normalized.payload.code).toBe('DI_TOKEN_NOT_FOUND');

    let invalid: unknown;
    try {
      // mosetta-allow-di-token: testing invalid token name error tag compatibility
      new SingleDiToken('NOT_SCOPED');
    } catch (err) {
      invalid = err;
    }
    expect(AppError.isAppError<DiInvalidTokenNameError>(invalid, 'DI_INVALID_TOKEN_NAME')).toBe(true);
  });

  it('checkDiTokens lint rule flags flat names and mismatched package prefixes while honoring allow annotations', () => {
    const dynPlaceholder = `$${'{name}'}`;
    const idPlaceholder = `$${'{id}'}`;
    const good = [
      'export const A = new SingleDiToken<string>(\'@mosetta/demo/a\');', // mosetta-allow-di-token: fixture string
      'export const B = new MultiDiToken<Record<string, number>>(\'@mosetta/demo/sub/b\');', // mosetta-allow-di-token: fixture string
      `export const C = (name: string) => new SingleDiToken<unknown>(\`@mosetta/demo/dyn/${dynPlaceholder}\`);`, // mosetta-allow-di-token: fixture string
    ].join('\n');
    expect(findDiTokenViolations(good, 'packages/demo/src/a.ts', '@mosetta/demo')).toEqual([]);

    const bad = [
      'const flat = new SingleDiToken<string>(\'FLAT_TOKEN\');', // mosetta-allow-di-token: fixture string
      'const wrongPkg = new SingleDiToken<string>(\'@mosetta/other/foo\');', // mosetta-allow-di-token: fixture string
      `const wrongTpl = new SingleDiToken<string>(\`@mosetta/other/${idPlaceholder}\`);`, // mosetta-allow-di-token: fixture string
      '// mosetta-allow-di-token: deliberate fixture',
      'const allowed = new SingleDiToken<string>(\'ALLOWED_FIXTURE\');', // mosetta-allow-di-token: fixture string
    ].join('\n');
    const violations = findDiTokenViolations(bad, 'packages/demo/src/b.ts', '@mosetta/demo');
    expect(violations).toHaveLength(3);
    expect(violations[0].message).toContain('Invalid DI token name');
    expect(violations[1].message).toContain('expected nearest package "@mosetta/demo"');
    expect(violations[2].message).toContain('must start with nearest package prefix "@mosetta/demo/"');
  });
});
