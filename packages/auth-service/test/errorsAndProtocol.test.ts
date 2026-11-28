import { AppError } from '@mosetta/core';
import { IdentityError } from '@mosetta/identity';
import { describe, expect, it } from 'vitest';
import {
  AuthConfigError,
  AuthCookies,
  AuthErrorBoundary,
  AuthProviderError,
  AuthRequestError,
  AuthServiceError,
  AuthSessionError,
} from '../src/auth-service';
import { AccountRequestParser } from '../src/http/accountQuery';
import { AuthHttpProtocol } from '../src/http/httpProtocol';
import { encodeAllowanceValue } from '../src/ui/consentPicker';

describe('AuthServiceError hierarchy and AuthErrorBoundary', () => {
  it('extends AppError with stable appErrorType, status, code, and safe exposure defaults', () => {
    const configErr = new AuthConfigError('secret-db-dsn leaked');
    expect(configErr).toBeInstanceOf(AppError);
    expect(configErr).toBeInstanceOf(AuthServiceError);
    expect(configErr.appErrorType).toBe('AUTH_CONFIG_ERROR');
    expect(configErr.code).toBe('INVALID_CONFIG');
    expect(configErr.status).toBe(500);
    expect(configErr.exposure).toBe('internal');

    const sessionPassErr = AuthSessionError.invalidPass('Expired session slot');
    expect(sessionPassErr.code).toBe('INVALID_PASS');
    expect(sessionPassErr.status).toBe(401);
    expect(sessionPassErr.retryable).toBe(false);

    const sessionUnavailErr = AuthSessionError.unavailable('CAS lease contended');
    expect(sessionUnavailErr.code).toBe('IDENTITY_UNAVAILABLE');
    expect(sessionUnavailErr.status).toBe(503);
    expect(sessionUnavailErr.retryable).toBe(true);

    const providerErr = new AuthProviderError('WorkOS HTTP 502 raw trace');
    expect(providerErr.code).toBe('IDENTITY_UNAVAILABLE');
    expect(providerErr.status).toBe(503);
    expect(providerErr.exposure).toBe('internal');

    const requestErr = new AuthRequestError('Duplicate query key', { publicMessage: 'Bad request parameter' });
    expect(requestErr.code).toBe('INVALID_REQUEST');
    expect(requestErr.status).toBe(400);
    expect(requestErr.exposure).toBe('public');
  });

  it('normalizes IdentityError, AuthServiceError, and unknown errors without leaking internal messages', async () => {
    const identityFailure = AuthErrorBoundary.toFailure(new IdentityError('FORBIDDEN'));
    expect(identityFailure).toEqual({
      status: 403,
      code: 'FORBIDDEN',
      message: new IdentityError('FORBIDDEN').message,
    });

    const internalFailure = AuthErrorBoundary.toFailure(new AuthConfigError('private-key-material'));
    expect(internalFailure.status).toBe(500);
    expect(internalFailure.code).toBe('INVALID_CONFIG');
    expect(internalFailure.message).not.toContain('private-key-material');

    const publicFailure = AuthErrorBoundary.toFailure(new AuthRequestError('Invalid field', { publicMessage: 'Invalid field' }));
    expect(publicFailure).toEqual({ status: 400, code: 'INVALID_REQUEST', message: 'Invalid field' });

    const unknownResponse = AuthErrorBoundary.toJsonResponse(new Error('raw-stack-secret'));
    expect(unknownResponse.status).toBe(503);
    expect(unknownResponse.headers.get('cache-control')).toBe('no-store');
    expect(unknownResponse.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = await unknownResponse.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('IDENTITY_UNAVAILABLE');
    expect(body.error.message).not.toContain('raw-stack-secret');
  });

  it('converts AuthServiceError and unknown failures to IdentityError and matches error codes', () => {
    const idErr = new IdentityError('INVALID_PASS');
    expect(AuthErrorBoundary.toIdentityError(idErr)).toBe(idErr);
    expect(AuthErrorBoundary.toIdentityError(new AuthConfigError('bad'))).toMatchObject({ code: 'INVALID_CONFIG', status: 500 });
    expect(AuthErrorBoundary.toIdentityError('unexpected', 'INVALID_REQUEST')).toMatchObject({ code: 'INVALID_REQUEST', status: 400 });

    expect(AuthErrorBoundary.isCode(idErr, 'INVALID_PASS')).toBe(true);
    expect(AuthErrorBoundary.isCode(AuthSessionError.invalidPass('bad'), 'INVALID_PASS')).toBe(true);
    expect(AuthErrorBoundary.isCode(new Error('nope'), 'INVALID_PASS')).toBe(false);
  });
});

describe('AuthCookies and AuthHttpProtocol', () => {
  it('parses repeated cookies, ignores malformed percent-encoding safely, and formats Set-Cookie', () => {
    const req = new Request('https://auth.test/', {
      headers: { cookie: 'a=first; a=%E0%A4%A; a=second%20val; b=other' },
    });
    expect(AuthCookies.values(req, 'a')).toEqual(['first', 'second val']);
    expect(AuthCookies.value(req, 'a')).toBe('first');
    expect(AuthCookies.value(req, 'missing')).toBeNull();
    expect(AuthCookies.header('sid', 'abc 123', { maxAge: 60 })).toBe(
      'sid=abc%20123; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax',
    );
    expect(AuthCookies.header('sid', 'v', { maxAge: 0, domain: 'mosetta.app' })).toContain('; Domain=mosetta.app');
  });

  it('validates opaque tokens, unique query keys, bearer tokens, and redirects with no-store', () => {
    expect(AuthHttpProtocol.isOpaqueToken('A'.repeat(43))).toBe(true);
    expect(AuthHttpProtocol.isOpaqueToken('A'.repeat(42))).toBe(false);
    expect(AuthHttpProtocol.isOpaqueToken(null)).toBe(false);

    const dup = new URLSearchParams('a=1&a=2');
    expect(AuthHttpProtocol.hasUniqueKeys(dup)).toBe(false);
    expect(AuthHttpProtocol.hasUniqueKeys(new URLSearchParams('a=1&b=2'), new Set(['a']))).toBe(false);
    expect(AuthHttpProtocol.hasUniqueKeys(new URLSearchParams('a=1'), new Set(['a', 'b']))).toBe(true);

    expect(AuthHttpProtocol.extractBearerToken(new Request('https://auth.test/'))).toBeNull();
    expect(AuthHttpProtocol.extractBearerToken(new Request('https://auth.test/', { headers: { authorization: 'Bearer tok.123' } }))).toBe('tok.123');
    expect(() => AuthHttpProtocol.extractBearerToken(new Request('https://auth.test/', { headers: { authorization: 'Basic abc' } }))).toThrow(IdentityError);

    const redir = AuthHttpProtocol.redirect('https://auth.test/next', { status: 303, cookies: ['c=1'] });
    expect(redir.status).toBe(303);
    expect(redir.headers.get('cache-control')).toBe('no-store');
    expect(redir.headers.get('referrer-policy')).toBe('no-referrer');
    expect(redir.headers.get('set-cookie')).toBe('c=1');
  });
});

describe('AccountRequestParser validation and error paths', () => {
  it('parses valid pagination and preset queries and rejects conflicting or malformed query parameters', () => {
    const paged = AccountRequestParser.parseAccountQuery(new URLSearchParams('beforeAt=1700000000&beforeId=fam-1'));
    expect(paged.before).toEqual({ createdAt: 1700000000, id: 'fam-1' });
    expect(paged.selectedExpiry).toBe('never');

    const withPreset = AccountRequestParser.parseAccountQuery(new URLSearchParams('preset=ci-palette&project=demo-site&updated=1'));
    expect(withPreset.preset?.id).toBe('ci-palette');
    expect(withPreset.project).toBe('demo-site');
    expect(withPreset.prefilledLabel).toBe('CI/CD (demo-site)');
    expect(withPreset.updated).toBe(true);

    // Pagination + preset together is forbidden.
    expect(() => AccountRequestParser.parseAccountQuery(new URLSearchParams('beforeAt=1&beforeId=x&preset=ci-palette'))).toThrow(IdentityError);
    // Missing beforeId or non-numeric beforeAt.
    expect(() => AccountRequestParser.parseAccountQuery(new URLSearchParams('beforeAt=abc&beforeId=x'))).toThrow(IdentityError);
    expect(() => AccountRequestParser.parseAccountQuery(new URLSearchParams('beforeAt=123'))).toThrow(IdentityError);
    // Unknown preset, bad updated flag, duplicate key, unknown key.
    expect(() => AccountRequestParser.parseAccountQuery(new URLSearchParams('preset=unknown'))).toThrow(IdentityError);
    expect(() => AccountRequestParser.parseAccountQuery(new URLSearchParams('updated=2'))).toThrow(IdentityError);
    expect(() => AccountRequestParser.parseAccountQuery(new URLSearchParams('extra=1'))).toThrow(IdentityError);
  });

  it('validates callback, edit form allowances, and program start forms', () => {
    expect(AccountRequestParser.parseCallbackQuery(new URLSearchParams('state=abc&code=def'))).toEqual({ state: 'abc', code: 'def' });
    expect(AccountRequestParser.parseCallbackQuery(new URLSearchParams('state=abc&error=access_denied'))).toEqual({ state: 'abc', code: null });
    expect(() => AccountRequestParser.parseCallbackQuery(new URLSearchParams('state=abc&code=1&error=access_denied'))).toThrow(IdentityError);
    expect(() => AccountRequestParser.parseCallbackQuery(new URLSearchParams('state=abc&error=server_error'))).toThrow(IdentityError);

    const templates = [{
      id: 'writer',
      name: 'Writer',
      projectId: 'proj-1',
      projectName: 'Proj 1',
      may: [{ projectId: 'proj-1', permission: 'content.edit', scopeId: 'common' }],
    }];
    const encoded = encodeAllowanceValue(templates[0].may[0]);
    expect(AccountRequestParser.resolveEditAllowances({ id: 'fam-1', 'allow.0.0': encoded }, templates)).toEqual(templates[0].may);
    expect(AccountRequestParser.resolveEditAllowances({ id: 'fam-1', 'role.0': 'writer' }, templates)).toEqual(templates[0].may);
    expect(() => AccountRequestParser.resolveEditAllowances({ id: 'fam-1', 'role.0': 'forged' }, templates)).toThrow(IdentityError);
    expect(() => AccountRequestParser.resolveEditAllowances({ id: 'fam-1', 'allow.0.0': 'proj-1|admin.all|common' }, templates)).toThrow(IdentityError);
    expect(() => AccountRequestParser.parseEditFormId({ id: 'fam-1', evil: '1' })).toThrow(IdentityError);
    expect(() => AccountRequestParser.parseProgramStartForm({ label: 'Key', expires: 'forever' })).toThrow(IdentityError);
  });
});
