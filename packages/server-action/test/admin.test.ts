import { describe, expect, it, vi } from 'vitest';
import { ADMIN_API_TOKEN, PLATFORM_TOKEN } from '../src/admin';
import { ServerRequestScope } from '../src/server/runtime';
import { IDENTITY_HEADER } from '../src/core/core';

describe('Admin SDK', () => {
  it('keeps invocation identity at the host and never falls back to public fetch', async () => {
    const incoming = new Request('https://site.test/action', { headers: { cookie: 'session=private' } });
    const outbound = vi.fn((request: Request) => Promise.resolve(Response.json({
      path: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), redirect: request.redirect,
    })));
    const port = ServerRequestScope.create([], incoming, { CALLER_OUTBOUND: { fetch: outbound } }).di.getByToken(ADMIN_API_TOKEN);
    const path = '/__mosetta__/project';
    const result = await port.fetch(path, { headers: { [IDENTITY_HEADER]: 'untrusted' } });
    expect(await result.json()).toEqual({ path, headers: {}, redirect: 'manual' });
    expect(() => port.fetch('https://other.test/')).toThrow();
    expect(() => port.fetch(path, { headers: { authorization: 'untrusted' } })).toThrow();
    const denied = ServerRequestScope.create([], incoming, {}).di.getByToken(ADMIN_API_TOKEN);
    expect(() => denied.fetch(path)).toThrow('Administrative delegation is unavailable');
    expect(outbound).toHaveBeenCalledTimes(1);
  });
});

it('maps the platform client to the private binding without accepting a network destination', async () => {
  const calls: [string, unknown][] = [];
  const port = ServerRequestScope.create([], new Request('https://site.test'), { PLATFORM: {
    fetch: async (request) => {
      expect(request.method).toBe('POST');
      expect(request.redirect).toBe('manual');
      expect(new URL(request.url).origin).toBe('https://platform.internal');
      calls.push([new URL(request.url).pathname, await request.json()]);
      if (calls.length === 1) return Response.json({ error: { code: 'SIGN_IN_REQUIRED' } }, { status: 401 });
      if (calls.length === 2) return new Response('Unavailable', { status: 503 });
      return Response.json({ id: 'one' });
    },
  } }).di.getByToken(PLATFORM_TOKEN)!;
  await expect(port.account()).rejects.toMatchObject({ code: 'SIGN_IN_REQUIRED' });
  await expect(port.account()).rejects.toMatchObject({ code: 'PLATFORM_UNAVAILABLE' });
  await expect(port.create('attempt', 'one')).resolves.toEqual({ id: 'one' });
  await port.siteIcon({ projectId: 'one', remove: true });
  await port.githubStatus();
  await port.githubRepositories();
  await port.githubGo({ step: 'add', back: null, state: null });
  await port.githubDone({ code: null, state: null, setupAction: null });
  await port.start('scout', { url: 'https://other.test' });
  await port.moveIn('attempt', 'one', { title: 'Imported' });
  await port.remove('one', 'one');
  expect(calls.map(([path]) => path)).toEqual([
    '/account', '/account', '/create', '/site-icon', '/github/status', '/github/repositories',
    '/github/go', '/github/done', '/start/scout', '/move-in', '/remove',
  ]);
  expect(calls[2][1]).toEqual({ requestId: 'attempt', subdomain: 'one' });
  expect(calls[9][1]).toEqual({ requestId: 'attempt', subdomain: 'one', onboarding: { title: 'Imported' } });
});
