import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import {
  GITHUB_PREFIX,
  GithubError,
  GithubRouteHandler,
  GithubUrlParser,
} from '../src/github';

describe('@mosetta/github errors, URL parser, and route handler', () => {
  it('constructs GithubError as an AppError subclass preserving status, retryable, and parentError', () => {
    const cause = new Error('bad pem');
    const keyErr = GithubError.invalidKey(cause);
    expect(keyErr).toBeInstanceOf(Error);
    expect(keyErr).toBeInstanceOf(AppError);
    expect(keyErr).toBeInstanceOf(GithubError);
    expect(AppError.isAnyAppError(keyErr)).toBe(true);
    expect(AppError.isAppError<GithubError>(keyErr, 'GITHUB_INVALID_KEY')).toBe(true);
    expect(keyErr.isMe(keyErr)).toBe(true);
    expect(keyErr.status).toBe(500);
    expect(keyErr.retryable).toBe(false);
    expect(keyErr.parentError).toBe(cause);

    const repoErr = GithubError.invalidRepository('../evil');
    expect(AppError.isAppError<GithubError>(repoErr, 'GITHUB_INVALID_REPO')).toBe(true);
    expect(repoErr.status).toBe(400);
    expect(repoErr.exposure).toBe('public');

    const rateLimited = GithubError.apiRefused('the repositories', 429, 'rate limit exceeded');
    expect(AppError.isAppError<GithubError>(rateLimited, 'GITHUB_API_ERROR')).toBe(true);
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.retryable).toBe(true);
    expect(rateLimited.message).toBe('GitHub refused the repositories: 429 rate limit exceeded');

    const notFound = GithubError.apiRefused('src/index.ts', 404);
    expect(notFound.status).toBe(404);
    expect(notFound.retryable).toBe(false);

    const oauthErr = GithubError.oauthRefused('bad_verification_code');
    expect(AppError.isAppError<GithubError>(oauthErr, 'GITHUB_AUTH_ERROR')).toBe(true);
    expect(oauthErr.status).toBe(401);

    const netErr = GithubError.networkFailed('the repository', cause);
    expect(AppError.isAppError<GithubError>(netErr, 'GITHUB_NETWORK_ERROR')).toBe(true);
    expect(netErr.retryable).toBe(true);
    expect(netErr.parentError).toBe(cause);

    const direct = new GithubError('custom github failure', { status: 503 });
    expect(AppError.isAppError<GithubError>(direct, 'GITHUB_ERROR')).toBe(true);
    expect(direct.status).toBe(503);
  });

  it('builds GitHub App install/authorize URLs and validates safe return paths', () => {
    expect(GithubUrlParser.installPage('mosetta-app')).toBe('https://github.com/apps/mosetta-app/installations/new');
    expect(GithubUrlParser.installPage('app/slug')).toBe('https://github.com/apps/app%2Fslug/installations/new');

    const authUrl = GithubUrlParser.authorizePage({
      clientId: 'cid',
      callback: 'https://cab.test/cb?x=1',
      state: 'st+1',
    });
    expect(authUrl).toBe('https://github.com/login/oauth/authorize?client_id=cid&redirect_uri=https%3A%2F%2Fcab.test%2Fcb%3Fx%3D1&state=st%2B1');
    expect(GithubUrlParser.authorizePage({ clientId: 'cid', callback: 'https://cab.test/cb', state: 'st' })).toContain('client_id=cid');

    expect(GithubUrlParser.safeReturnPath('/start?step=2', 'sites.test')).toBe('/start?step=2');
    expect(GithubUrlParser.safeReturnPath('https://demo.sites.test/workbench?tab=1', 'sites.test')).toBe('https://demo.sites.test/workbench?tab=1');

    const unsafe = [
      null,
      undefined,
      '',
      '//evil.example/steal',
      '/\\evil.example',
      'https://other.example/workbench',
      'http://demo.sites.test/workbench',
      'https://a.b.sites.test/workbench',
      'https://demo.sites.test:8443/workbench',
      'https://user:pass@demo.sites.test/workbench',
      'javascript:alert(1)',
      'not a url',
    ];
    for (const candidate of unsafe) {
      expect(GithubUrlParser.safeReturnPath(candidate, 'sites.test'), String(candidate)).toBe('/start');
    }
    expect(GithubUrlParser.safeReturnPath('https://demo.sites.test/workbench', null)).toBe('/start');
  });

  it('validates repository names and parses RFC 5988 GitHub pagination links safely', () => {
    expect(GithubUrlParser.assertRepositoryName('acme/site.web_1-2')).toBe('acme/site.web_1-2');
    expect(() => GithubUrlParser.assertRepositoryName('../bad')).toThrow(GithubError);
    expect(() => GithubUrlParser.assertRepositoryName('owner/repo/extra')).toThrow(GithubError);
    expect(() => GithubUrlParser.assertRepositoryName('just-owner')).toThrow(GithubError);

    expect(GithubUrlParser.nextPageUrl(
      '<https://api.github.com/user/installations?page=2>; rel="next", <https://api.github.com/user/installations?page=5>; rel="last"',
    )).toBe('https://api.github.com/user/installations?page=2');
    expect(GithubUrlParser.nextPageUrl('<https://api.github.com/user/installations?page=1>; rel="prev"')).toBeNull();
    expect(GithubUrlParser.nextPageUrl('<https://evil.example/steal?page=2>; rel="next"')).toBeNull();
    expect(GithubUrlParser.nextPageUrl('<not-a-url>; rel="next"')).toBeNull();
    expect(GithubUrlParser.nextPageUrl(null)).toBeNull();
  });

  it('redirects valid cabinet GitHub routes and rejects unknown steps or non-GET methods', async () => {
    const handler = new GithubRouteHandler();
    for (const step of ['connect', 'add', 'setup', 'callback']) {
      const res = handler.handle(new Request(`https://cab.test${GITHUB_PREFIX}/${step}?code=abc&state=xyz`));
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`/github/${step}?code=abc&state=xyz`);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }

    const unknown = handler.handle(new Request(`https://cab.test${GITHUB_PREFIX}/unknown`));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: 'NOT_HERE' } });

    const wrongMethod = handler.handle(new Request(`https://cab.test${GITHUB_PREFIX}/callback`, { method: 'POST' }));
    expect(wrongMethod.status).toBe(405);
    expect(await wrongMethod.json()).toEqual({ error: { code: 'METHOD' } });
  });
});
