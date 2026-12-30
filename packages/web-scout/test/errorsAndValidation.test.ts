import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import {
  ScoutError,
  ScreenshotError,
  SiteAddressValidator,
} from '../src/web-scout';

describe('@mosetta/web-scout errors and SiteAddressValidator', () => {
  it('constructs ScoutError as an AppError subclass with typed codes and parentError', () => {
    const cause = new Error('DNS failed');
    const unreachable = ScoutError.unreachable('acme.example', cause);
    expect(unreachable).toBeInstanceOf(Error);
    expect(unreachable).toBeInstanceOf(AppError);
    expect(unreachable).toBeInstanceOf(ScoutError);
    expect(AppError.isAnyAppError(unreachable)).toBe(true);
    expect(AppError.isAppError<ScoutError>(unreachable, 'SCOUT_FETCH_FAILED')).toBe(true);
    expect(unreachable.isMe(unreachable)).toBe(true);
    expect(unreachable.status).toBe(502);
    expect(unreachable.retryable).toBe(true);
    expect(unreachable.parentError).toBe(cause);
    expect(unreachable.message).toBe('acme.example did not answer');

    const invalid = ScoutError.invalidAddress('bad://url', cause);
    expect(AppError.isAppError<ScoutError>(invalid, 'SCOUT_INVALID_URL')).toBe(true);
    expect(invalid.status).toBe(400);
    expect(invalid.parentError).toBe(cause);

    const nonPublic = ScoutError.nonPublicAddress('127.0.0.1');
    expect(AppError.isAppError<ScoutError>(nonPublic, 'SCOUT_NON_PUBLIC_URL')).toBe(true);
    expect(nonPublic.details).toEqual({ hostname: '127.0.0.1' });

    const direct = new ScoutError('custom failure');
    expect(AppError.isAppError<ScoutError>(direct, 'SCOUT_ERROR')).toBe(true);
    expect(direct.message).toBe('custom failure');
  });

  it('constructs ScreenshotError as an AppError subclass preserving status, retryable, and parentError', () => {
    const cause = new Error('socket closed');
    const openErr = ScreenshotError.openFailed('https://acme.example/', cause);
    expect(openErr).toBeInstanceOf(AppError);
    expect(openErr).toBeInstanceOf(ScreenshotError);
    expect(AppError.isAppError<ScreenshotError>(openErr, 'SCREENSHOT_OPEN_FAILED')).toBe(true);
    expect(openErr.parentError).toBe(cause);
    expect(openErr.retryable).toBe(true);
    expect(openErr.message).toContain('socket closed');

    const http503 = ScreenshotError.httpFailed('https://acme.example/', 503, 'overloaded');
    expect(AppError.isAppError<ScreenshotError>(http503, 'SCREENSHOT_HTTP_ERROR')).toBe(true);
    expect(http503.status).toBe(503);
    expect(http503.retryable).toBe(true);

    const http400 = ScreenshotError.httpFailed('https://acme.example/', 400, 'bad clip');
    expect(http400.status).toBe(400);
    expect(http400.retryable).toBe(false);

    const empty = ScreenshotError.invalidSize('https://acme.example/', 0);
    expect(AppError.isAppError<ScreenshotError>(empty, 'SCREENSHOT_EMPTY')).toBe(true);

    const huge = ScreenshotError.invalidSize('https://acme.example/', 20_000_000);
    expect(AppError.isAppError<ScreenshotError>(huge, 'SCREENSHOT_TOO_LARGE')).toBe(true);

    const direct = new ScreenshotError('plain error');
    expect(AppError.isAppError<ScreenshotError>(direct, 'SCREENSHOT_ERROR')).toBe(true);
  });

  it('validates public HTTP(S) addresses and blocks SSRF targets', () => {
    expect(SiteAddressValidator.parse('  acme.example/docs  ').toString()).toBe('https://acme.example/docs');
    expect(SiteAddressValidator.parse('http://example.com/a').toString()).toBe('http://example.com/a');
    expect(SiteAddressValidator.parse('https://172.32.0.1/ok').toString()).toBe('https://172.32.0.1/ok');
    expect(SiteAddressValidator.parse('andy-web.dev').toString()).toBe('https://andy-web.dev/');

    const invalidInputs = ['', '   ', 'javascript:alert(1)', 'ftp://example.com', 'file:///etc/passwd', 'http://'];
    for (const input of invalidInputs) {
      expect(() => SiteAddressValidator.parse(input), input).toThrow(ScoutError);
    }

    const privateHosts = [
      'localhost',
      'localhost:3000',
      'http://localhost./secret',
      'http://sub.localhost/secret',
      'http://127.0.0.1/admin',
      'http://10.0.0.1/',
      'http://100.64.0.1/',
      'http://100.127.255.254/',
      'http://172.16.0.1/',
      'http://172.24.5.6/',
      'http://172.31.255.254/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://224.0.0.1/',
      'http://255.255.255.255/',
      'http://0.0.0.0/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://service.local/',
      'http://metadata.internal/',
      'http://metadata.google.internal/',
      'http://host.localdomain/',
      'http://router.home.arpa/',
      'http://sqld:8080/',
      'http://sqld./',
      'intranet',
    ];
    for (const host of privateHosts) {
      try {
        SiteAddressValidator.parse(host);
        expect.unreachable(`expected ${host} to be rejected`);
      } catch (caught) {
        expect(AppError.isAppError<ScoutError>(caught, 'SCOUT_NON_PUBLIC_URL'), host).toBe(true);
      }
    }

    expect(() => SiteAddressValidator.parse('https://user:pass@acme.example/')).toThrow(ScoutError);
    expect(() => SiteAddressValidator.parse('https://public.example@127.0.0.1/')).toThrow(ScoutError);

    expect(SiteAddressValidator.parseHttpUrl('https://100.63.0.1/ok').toString()).toBe('https://100.63.0.1/ok');
    expect(SiteAddressValidator.parseHttpUrl('https://100.128.0.1/ok').toString()).toBe('https://100.128.0.1/ok');
    expect(() => SiteAddressValidator.parseHttpUrl('acme.example')).toThrow(ScoutError);
    expect(() => SiteAddressValidator.parseHttpUrl('http://')).toThrow(ScoutError);
    expect(() => SiteAddressValidator.parseHttpUrl('file:///etc/passwd')).toThrow(ScoutError);
    expect(() => SiteAddressValidator.parseHttpUrl('http://127.0.0.1:8080/internal-admin')).toThrow(ScoutError);

    expect(SiteAddressValidator.tryResolve('/about', new URL('https://acme.example/'))?.toString()).toBe('https://acme.example/about');
    expect(SiteAddressValidator.tryResolve('http://[bad', new URL('https://acme.example/'))).toBeNull();
  });
});
