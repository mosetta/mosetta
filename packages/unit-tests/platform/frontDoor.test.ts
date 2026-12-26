// The front door of the platform's own domain: the cabinet's old addresses go to its own host, the
// rest is the landing site's, asked of the platform's Worker under the landing's host.
import { describe, expect, it } from 'vitest';
import { frontDoorOf, serveFrontDoor, serveSiteFront, siteFrontOf } from '../../host-platform/src/platform';

import { IdentityHostAccess } from '../../auth-service/src/consumerEntry';
import { AccessPolicy } from '../../server-action/src/access/access';
import { hostIdentityFixture, firstParty } from './hostIdentityFixture';

const VOUCHED_HEADER = 'x-mosetta-vouched';
const CABINET = 'https://platform.mosetta.org';

function platformSeeing(answer: (request: Request) => Response = () => new Response('landing')) {
  const seen: Request[] = [];
  return {
    seen,
    binding: { fetch: (request: Request) => {
      seen.push(request);
      return Promise.resolve(answer(request));
    } },
  };
}

describe('the front door', () => {
  it('is there only where the installation names its host', () => {
    expect(frontDoorOf('', CABINET)).toBeNull();
    expect(frontDoorOf('mosetta.org', '')).toBeNull();
    expect(frontDoorOf('mosetta.org', CABINET)).toMatchObject({ host: 'mosetta.org', landing: null });
    expect(frontDoorOf('mosetta.org', CABINET, 'landing.mosetta.app')?.landing, 'no binding — no landing').toBeNull();
  });

  it('the cabinet\'s old addresses go to its host, method and body kept', async () => {
    const { seen, binding } = platformSeeing();
    const door = frontDoorOf('mosetta.org', CABINET, 'landing.mosetta.app', binding)!;
    for (const path of ['/workbench', '/workbench/pages/home?x=1', '/sites/acme/domain', '/tokens', '/cli/ABCD', '/start?from=x', '/__mosetta__/sign-in/poll']) {
      const answer = await serveFrontDoor(new Request(`https://mosetta.org${path}`, { method: 'POST' }), door);
      expect(answer.status, path).toBe(308);
      expect(answer.headers.get('location')).toBe(`${CABINET}${path}`);
    }
    expect(seen).toHaveLength(0);
  });

  it('the rest is the landing\'s — under its own host, without the visitor\'s cookies', async () => {
    const { seen, binding } = platformSeeing();
    const door = frontDoorOf('mosetta.org', CABINET, 'landing.mosetta.app', binding)!;
    const answer = await serveFrontDoor(new Request('https://mosetta.org/pricing?utm_source=x', { headers: { cookie: 'mosetta-session=abc', accept: 'text/html' } }), door);
    expect(await answer.text()).toBe('landing');
    expect(seen[0].url).toBe('https://landing.mosetta.app/pricing?utm_source=x');
    expect(seen[0].headers.get('cookie')).toBeNull();
    expect(seen[0].headers.get('accept')).toBe('text/html');
  });

  it('forwards anonymous batches to the site that served the page without redirecting the browser', async () => {
    const { seen, binding } = platformSeeing(() => new Response(null, { status: 202 }));
    const door = frontDoorOf('front.test', 'https://cabinet.test', 'site.test', binding)!;
    const front = siteFrontOf('site.test', binding)!;
    const batch = (origin: string) => new Request(origin + '/__mosetta__/t', {
      method: 'POST', headers: { origin, cookie: 'private', authorization: 'private' }, body: 'batch',
    });
    const apex = await serveFrontDoor(batch('https://front.test'), door);
    const cabinet = await serveSiteFront(batch('https://cabinet.test'), front, () => Promise.resolve(new Response(null, { status: 404 })));
    expect([apex.status, cabinet.status]).toEqual([202, 202]);
    expect(seen).toHaveLength(2);
    for (const request of seen) {
      expect(request.url).toBe('https://site.test/__mosetta__/t');
      expect(request.headers.get('origin')).toBe('https://site.test');
      expect(request.headers.has('cookie')).toBe(false);
      expect(request.headers.has('authorization')).toBe(false);
      expect(await request.text()).toBe('batch');
    }
    const foreign = batch('https://front.test');
    foreign.headers.set('origin', 'https://external.test');
    await serveFrontDoor(foreign, door);
    expect(seen[2].headers.get('origin')).toBe('https://external.test');
  });

  it('a redirect of the landing keeps the visitor on this host', async () => {
    const { binding } = platformSeeing((request) => new Response(null, { status: 301, headers: { location: new URL('/new', request.url).toString() } }));
    const door = frontDoorOf('mosetta.org', CABINET, 'landing.mosetta.app', binding)!;
    const answer = await serveFrontDoor(new Request('https://mosetta.org/old'), door);
    expect(answer.status).toBe(301);
    expect(answer.headers.get('location')).toBe('https://mosetta.org/new');
  });

  it('an address of the landing that asks a program to sign in is named here; signing in stays on the landing', async () => {
    const { seen, binding } = platformSeeing((request) => {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        return Response.json({ resource: `${url.origin}${url.pathname.slice('/.well-known/oauth-protected-resource'.length)}`, authorization_servers: ['https://root.test'] });
      }
      return Response.json({ error: 'sign in' }, { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource${url.pathname}"` } });
    });
    const door = frontDoorOf('mosetta.org', CABINET, 'landing.mosetta.app', binding)!;
    const asked = await serveFrontDoor(new Request('https://mosetta.org/mcp', { method: 'POST', headers: { authorization: 'Bearer invalid-public-credential', cookie: 'a=b' } }), door);
    expect(asked.status).toBe(401);
    expect(asked.headers.get('www-authenticate')).toBe('Bearer resource_metadata="https://mosetta.org/.well-known/oauth-protected-resource/mcp"');
    expect(seen[0].headers.get('authorization'), 'public landing proxy carries no credential').toBeNull();
    expect(seen[0].headers.get('cookie')).toBeNull();

    const metadata = await serveFrontDoor(new Request('https://mosetta.org/.well-known/oauth-protected-resource/mcp'), door);
    expect(await metadata.json()).toEqual({ resource: 'https://mosetta.org/mcp', authorization_servers: ['https://root.test'] });
  });

  it('without a landing the front page is the cabinet, for now', async () => {
    const door = frontDoorOf('mosetta.org', CABINET)!;
    const answer = await serveFrontDoor(new Request('https://mosetta.org/'), door);
    expect(answer.status).toBe(302);
    expect(answer.headers.get('location')).toBe(`${CABINET}/`);
  });
});

describe('the cabinet host in front of the platform site', () => {
  async function setup() {
    const root = await hostIdentityFixture();
    const cookie = await root.cookie(root.octocat, CABINET);
    const { token } = await root.issue(root.octocat, [{ projectId: root.acme.id, permission: 'secrets.manage', scopeId: '*' }]);
    const pages: Request[] = [];
    const forwarded: Request[] = [];
    const own: Request[] = [];
    const front = siteFrontOf('cabinet.mosetta.app', { fetch: async (request) => {
      if (!request.headers.has('authorization')) {
        pages.push(request);
        return new URL(request.url).pathname.startsWith('/__mosetta__/') ? new Response(null, { status: 401 }) : new Response('page');
      }
      forwarded.push(request);
      const caller = await root.adapter(request).caller();
      if (!caller) return new Response(null, { status: 401 });
      if (new URL(request.url).pathname === '/__mosetta__/secrets' && !new AccessPolicy(root.acme.id, caller.current.scopeIds).can(caller.current, 'secrets.manage', '*')) return new Response(null, { status: 403 });
      return Response.json({ ok: true });
    } })!;
    const serve = async (request: Request) => {
      try {
        const access = root.adapter(request, root.cabinet.id);
        return await serveSiteFront(request, front, (r) => {
          own.push(r);
          return Promise.resolve(new Response('own'));
        }, (target, send) => access.forward(target, send));
      } catch (error) {
        return IdentityHostAccess.failure(error);
      }
    };
    return { pages, forwarded, own, serve, cookie, token, calls: root.calls };
  }

  it('exists only for a configured site and bound platform', () => {
    expect(siteFrontOf('', platformSeeing().binding)).toBeNull();
    expect(siteFrontOf('cabinet.mosetta.app', null)).toBeNull();
    expect(siteFrontOf('Cabinet.Mosetta.App', platformSeeing().binding)?.site).toBe('cabinet.mosetta.app');
  });

  it('routes editor and recovery requests to the authenticated project only on its own host', async () => {
    const { seen, binding } = platformSeeing();
    const front = siteFrontOf('platform.test', binding)!;
    const own = () => Promise.resolve(new Response(null, { status: 501 }));
    for (const path of ['/workbench/pages', '/__mosetta__/distributions/recovery', '/__mosetta__/distributions',
      '/__mosetta__/distributions/capabilities', '/__mosetta__/content/commands']) {
      const request = new Request('https://platform.test' + path, { headers: { cookie: 'session' } });
      expect((await serveSiteFront(request, front, own)).status).toBe(200);
      expect(seen.at(-1)).toBe(request);
    }
    for (const path of ['https://alias.test/__mosetta__/distributions', 'https://platform.test/__mosetta__/distributionsXYZ']) {
      expect((await serveSiteFront(new Request(path), front, own)).status).toBe(501);
    }
    expect(seen).toHaveLength(5);
  });

  it('keeps cabinet endpoints local and proxies site routes without hardcoded /workbench redirects', async () => {
    const { own, pages, serve, cookie } = await setup();
    expect(await (await serve(new Request(CABINET + '/__mosetta__/projects', { headers: firstParty(cookie) }))).text()).toBe('own');
    expect(own[0].headers.get('cookie')).toBe(cookie);
    const forwardedPage = await serve(new Request(CABINET + '/workbench/pages/home?x=1'));
    expect(forwardedPage.status).toBe(200);
    expect(pages).toHaveLength(1);
    expect(pages[0].url).toBe('https://cabinet.mosetta.app/workbench/pages/home?x=1');
  });

  it('forwards site secrets through the selected real pass, strips assertions and cookies, and preserves CSRF rules', async () => {
    const signed = await setup();
    const put = (headers: Record<string, string>) => new Request(CABINET + '/__mosetta__/sites/acme/secrets', { method: 'PUT',
      headers: { 'content-type': 'application/json', ...firstParty(signed.cookie), [VOUCHED_HEADER]: 'forged', ...headers }, body: '{"scope":"/acme","name":"X","value":"v","secret":true}' });
    expect((await signed.serve(put({ origin: CABINET }))).status).toBe(200);
    expect(signed.forwarded[0].url).toBe('https://acme.mosetta.app/__mosetta__/secrets');
    expect(signed.forwarded[0].method).toBe('PUT');
    expect(signed.forwarded[0].headers.get(VOUCHED_HEADER)).toBeNull();
    expect(signed.forwarded[0].headers.get('authorization')).toMatch(/^Bearer ey/);
    expect(signed.forwarded[0].headers.get('origin')).toBe('https://acme.mosetta.app');
    expect(signed.forwarded[0].headers.get('cookie')).toBeNull();
    expect(await signed.forwarded[0].text()).toContain('"name":"X"');
    expect(signed.own).toHaveLength(0);
    const program = await setup();
    expect((await program.serve(new Request(CABINET + '/__mosetta__/sites/acme/secrets', { headers: { authorization: 'Bearer ' + program.token } }))).status).toBe(200);
    expect(program.forwarded[0].headers.get('authorization')).toBe('Bearer ' + program.token);
    const elsewhere = await setup();
    expect((await elsewhere.serve(put({ origin: 'https://evil.example' }))).status).toBe(403);
    expect(elsewhere.forwarded).toHaveLength(0);
    expect((await (await setup()).serve(new Request(CABINET + '/__mosetta__/sites/acme/secrets'))).status).toBe(401);
    const odd = await setup();
    for (const path of ['/__mosetta__/sites/a.b/secrets', '/__mosetta__/sites/acme/notes', '/__mosetta__/sites/-x/secrets']) {
      expect(await (await odd.serve(new Request(CABINET + path))).text(), path).toBe('own');
    }
    expect(odd.forwarded).toHaveLength(0);
  });

  it('proxies ordinary pages anonymously, rewrites the referer, and performs no identity I/O', async () => {
    const { pages, forwarded, serve, cookie, calls } = await setup();
    const answer = await serve(new Request(CABINET + '/tokens', { headers: { ...firstParty(cookie), [VOUCHED_HEADER]: '{"login":"forged"}', referer: CABINET + '/' } }));
    expect(await answer.text()).toBe('page');
    expect(forwarded).toHaveLength(0);
    expect(pages[0].url).toBe('https://cabinet.mosetta.app/tokens');
    expect(pages[0].headers.get('cookie')).toBeNull();
    expect(pages[0].headers.get('authorization')).toBeNull();
    expect(pages[0].headers.get(VOUCHED_HEADER)).toBeNull();
    expect(pages[0].headers.get('referer')).toBe('https://cabinet.mosetta.app/');
    expect(calls).toEqual({ keys: 0, current: 0, profile: 0, browser: 0 });
  });

  it('forwards first-party actions with the selected pass and leaves visitors and cross-site cookie requests anonymous', async () => {
    const signed = await setup();
    const action = (cookie: string) => new Request(CABINET + '/api/server-action/@mosetta/cabinet@0.0.34/projects/server/mySites', { method: 'POST', headers: { origin: CABINET, cookie } });
    await signed.serve(action(signed.cookie));
    expect(signed.forwarded[0].headers.get(VOUCHED_HEADER)).toBeNull();
    expect(signed.forwarded[0].headers.get('authorization')).toMatch(/^Bearer ey/);
    expect(signed.forwarded[0].headers.get('origin')).toBe('https://cabinet.mosetta.app');
    expect(signed.forwarded[0].headers.get('cookie')).toBeNull();
    expect(signed.pages).toHaveLength(0);
    const visitor = await setup();
    await visitor.serve(action(''));
    expect(visitor.forwarded).toHaveLength(0);
    expect(visitor.pages[0].headers.get(VOUCHED_HEADER)).toBeNull();
    const crossSite: Record<string, string>[] = [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }];
    for (const headers of crossSite) {
      const elsewhere = await setup();
      await elsewhere.serve(new Request(CABINET + '/api/server-action/m/a', { method: 'POST', headers: { cookie: elsewhere.cookie, ...headers } }));
      expect(elsewhere.forwarded, JSON.stringify(headers)).toHaveLength(0);
      expect(elsewhere.pages[0].headers.get(VOUCHED_HEADER)).toBeNull();
      if ('origin' in headers) expect(elsewhere.pages[0].headers.get('origin')).toBe('https://evil.example');
    }
  });
});
