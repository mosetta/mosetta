import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { PREVIEW_GRANT_PARAM, tradeViewLink } from '../src/host/gateKeeper';
import { asLooked, lookOf, serveDrafts } from '../src/host/previewOverride';
import { sharePreview } from '../src/host/hostPreviewDoors';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import { signViewGrant } from '../src/tokens/tokens';

const SECRET = 'unit-test-preview-session-secret-32b';
const NOW = new Date('2026-11-28T00:00:00.000Z');

async function makeGrantUrl(pathname: string, previewToken: string): Promise<string> {
  const grant = await signViewGrant(
    { sub: 'owner-1', via: 'oidc', login: 'owner' },
    'template.mosetta.link',
    {
      previewToken,
      override: null,
      resource: {
        target: {
          resourceId: 'res-1',
          incarnation: 'inc-1',
          accessVersion: 1,
        },
        proof: 'test-proof',
      },
    },
    SECRET,
    NOW,
    3600,
  );
  const url = new URL(`https://template.mosetta.link${pathname}`);
  url.searchParams.set('previewToken', previewToken);
  url.searchParams.set(PREVIEW_GRANT_PARAM, grant);
  return url.toString();
}

function makePreview(): NonNullable<IHostConfig['preview']> {
  return {
    issue: vi.fn(),
    open: vi.fn().mockResolvedValue({ projectId: 'proj-1', previewToken: 'workbenchTelemetryMetrics.r1', scopeId: 'common', accessVersion: 1 }),
    held: vi.fn().mockResolvedValue(null),
  };
}

describe('tradeViewLink on editPages (/workbench/*)', () => {
  it('keeps repeated preview redirects within the cookie budget without touching unrelated cookies', async () => {
    const jar = new Map([['session', 'owner'], ['mosetta-look', 'look']]);
    const preview = makePreview();
    const config = { sessionSecret: SECRET, editPages: ['/workbench'], preview };
    const open = async (target: string) => {
      const url = await makeGrantUrl('/', target);
      const cookie = Array.from(jar, ([name, value]) => `${name}=${value}`).join('; ');
      const response = await tradeViewLink(new Request(url, { headers: { cookie } }), config, NOW);
      expect(response?.status).toBe(302);
      for (const header of response!.headers.getSetCookie()) {
        const [pair] = header.split(';');
        const [name, value] = pair.split('=');
        expect(name.startsWith('mosetta-preview.')).toBe(true);
        if (header.includes('Max-Age=0;')) {
          expect(name).not.toBe('mosetta-preview.' + target);
          jar.delete(name);
        } else jar.set(name, value);
      }
      expect(jar.get('mosetta-preview.' + target)).toBe(new URL(url).searchParams.get(PREVIEW_GRANT_PARAM));
    };
    for (let i = 0; i < 20; i++) await open('labCard.r' + (i + 1));
    expect(jar.has('mosetta-preview.labCard.r1')).toBe(false);
    expect(jar.has('mosetta-preview.labCard.r19')).toBe(true);
    const count = jar.size;
    await open('labCard.r20');
    expect(jar.size).toBe(count);
    expect(jar.get('session')).toBe('owner');
    expect(jar.get('mosetta-look')).toBe('look');
    expect(Array.from(jar, ([name, value]) => name.length + value.length + 3).reduce((a, b) => a + b)).toBeLessThan(4300);
  });

  it('issues a look only on the selected site and checks its project again when trading the link and using the cookie', async () => {
    const origin = 'https://site.test';
    const projectId = 'project-a';
    const config = { projectId, sessionSecret: SECRET, editPages: [], people: new Map([['owner', [{ projectId, permission: '*', scopeId: '*' }]]]) };
    const options = { session: { sub: 'owner', login: 'Owner', via: 'test', iat: 0, exp: 1 }, now: NOW };
    const issue = (path: string) => sharePreview(new Request(origin + '/__mosetta__/preview/share', {
      method: 'POST', body: JSON.stringify({ previewOverride: '', path }),
    }), config as unknown as IHostConfig, options);
    expect((await issue('//another.example/page')).status).toBe(400);
    const shared = await issue('/page');
    const link = (await shared.json() as { url: string }).url;
    expect(new URL(link).origin).toBe(origin);
    const accepted = await tradeViewLink(new Request(link), config, NOW);
    expect(accepted?.status).toBe(302);
    const cookie = accepted!.headers.get('set-cookie')!.split(';')[0];
    const request = new Request(origin + '/page?previewOverride=', { headers: { cookie } });
    expect((await lookOf(request, SECRET, NOW, [], projectId)).on).toBe(true);
    expect((await tradeViewLink(new Request(link), { ...config, projectId: 'project-b' }, NOW))?.status).toBe(403);
    expect((await lookOf(request, SECRET, NOW, [], 'project-b')).response?.status).toBe(403);
  });
  it('blocks anonymous and non-editor visitors from trading previewGrant on /workbench/*', async () => {
    const url = await makeGrantUrl('/workbench/telemetry/metrics', 'workbenchTelemetryMetrics.r1');
    const preview = makePreview();

    const anonRes = await tradeViewLink(new Request(url), {
      sessionSecret: SECRET,
      editPages: ['/workbench'],
      preview,
      identity: { caller: () => Promise.resolve(null), forward: vi.fn() } as unknown as IHostConfig['identity'],
    }, NOW);
    expect(anonRes).toBeNull();
    expect(preview.open).not.toHaveBeenCalled();

    const nonEditorRes = await tradeViewLink(new Request(url), {
      sessionSecret: SECRET,
      editPages: ['/workbench'],
      preview,
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'viewer-1', via: 'oidc', login: 'viewer' },
          current: { may: [], scopeIds: [] },
        }),
        forward: vi.fn(),
      } as unknown as IHostConfig['identity'],
    }, NOW);
    expect(nonEditorRes).toBeNull();
    expect(preview.open).not.toHaveBeenCalled();
  });

  it('allows an already signed-in owner/editor to trade their previewGrant on /workbench/*', async () => {
    const url = await makeGrantUrl('/workbench/telemetry/metrics', 'workbenchTelemetryMetrics.r1');
    const preview = makePreview();

    const ownerRes = await tradeViewLink(new Request(url), {
      sessionSecret: SECRET,
      editPages: ['/workbench'],
      preview,
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'owner-1', via: 'oidc', login: 'owner' },
          current: { may: ['content.read', 'content.edit'], scopeIds: ['common'] },
        }),
        forward: vi.fn(),
      } as unknown as IHostConfig['identity'],
    }, NOW);

    expect(ownerRes).not.toBeNull();
    expect(ownerRes!.status).toBe(302);
    expect(ownerRes!.headers.get('location')).toBe('https://template.mosetta.link/workbench/telemetry/metrics?previewToken=workbenchTelemetryMetrics.r1');
    expect(ownerRes!.headers.get('set-cookie')).toContain('mosetta-preview.workbenchTelemetryMetrics.r1=');
    expect(preview.open).toHaveBeenCalledTimes(1);
  });

  it('never trades previewGrant on /api/server-action/* even for an owner', async () => {
    const url = await makeGrantUrl('/api/server-action/foo', 'home.r1');
    const preview = makePreview();
    const res = await tradeViewLink(new Request(url), {
      sessionSecret: SECRET,
      editPages: ['/workbench'],
      preview,
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'owner-1', via: 'oidc', login: 'owner' },
          current: { may: ['content.read', 'content.edit'], scopeIds: ['common'] },
        }),
        forward: vi.fn(),
      } as unknown as IHostConfig['identity'],
    }, NOW);
    expect(res).toBeNull();
    expect(preview.open).not.toHaveBeenCalled();
  });

  it('handles dotted npm palette names in lookOf and tradeViewLink without breaking acme.card', async () => {
    const grant = await signViewGrant(
      { sub: 'owner-1', via: 'oidc', login: 'owner' },
      'template.mosetta.link',
      { previewToken: null, override: 'my.pkg:d-1', resource: null },
      SECRET,
      NOW,
      3600,
    );
    const req = new Request('https://template.mosetta.link/?previewOverride=my.pkg:d-1', {
      headers: { cookie: `mosetta-look=${encodeURIComponent(grant)}` },
    });
    expect(await lookOf(req, SECRET, NOW, ['my.pkg', 'my.pkg.sub'])).toEqual({ key: 'my.pkg:d-1', on: true });

    const traded = await tradeViewLink(
      new Request(`https://template.mosetta.link/?previewOverride=my.pkg:d-1&${PREVIEW_GRANT_PARAM}=${encodeURIComponent(grant)}`),
      {
        sessionSecret: SECRET,
        editPages: ['/workbench'],
        providers: [{ name: 'my-pkg', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.test/' }, source: 'my.pkg' }],
      },
      NOW,
    );
    expect(traded?.status).toBe(302);
  });

  it('MENU inline script whole-draft filter preserves my.pkg.sub rules when changing my.pkg', async () => {
    let injected = '';
    vi.stubGlobal('HTMLRewriter', class {
      on(_sel: string, handlers: { element(el: { append(s: string): void }): void }) {
        handlers.element({
          append: (s: string) => {
            injected += s;
          },
        });
        return { transform: (r: Response) => r };
      }
    });
    try {
      asLooked(
        new Request('https://template.mosetta.link/'),
        new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } }),
      );
      const match = /<script>([\s\S]*)<\/script>/.exec(injected);
      expect(match).not.toBeNull();
      let assigned = '';
      const listeners = new Map<string, (() => Promise<void> | void)[]>();
      const selects: { dataset: Record<string, string>; value: string; addEventListener: (ev: string, fn: () => void) => void }[] = [
        { dataset: { whole: 'my.pkg' }, value: 'd-9', addEventListener: (_e, fn) => listeners.set('whole', [fn]) },
      ];
      const fakePanel = {
        className: '',
        innerHTML: '',
        remove: () => undefined,
        querySelector: () => ({ addEventListener: () => undefined }),
        querySelectorAll: (sel: string) => (sel === 'select[data-whole]' ? selects : []),
      };
      const fakeButton = { addEventListener: (_e: string, fn: () => Promise<void>) => listeners.set('btn', [fn]) };
      const fakeHost = { innerHTML: '', appendChild: () => undefined, querySelector: () => fakeButton };
      const fakeDoc = {
        querySelector: () => ({ attachShadow: () => fakeHost }),
        createElement: () => fakePanel,
      };
      const fakeLoc = {
        href: 'https://template.mosetta.link/?previewOverride=my.pkg:d-1,my.pkg.sub.card:d-2,my.pkg.sub:d-6,@acme/shop.forms/pay:d-3',
        assign: (u: string) => {
          assigned = u;
        },
      };
      const fakeFetch = () => Promise.resolve(Response.json({
        palettes: [
          { palette: 'my.pkg', drafts: [{ id: 'd-1', version: '1.0.0', blocks: ['card'] }, { id: 'd-9', version: '1.0.1', blocks: ['card'] }] },
          { palette: 'my.pkg.sub', drafts: [{ id: 'd-6', version: '1.0.0', blocks: ['card'] }] },
        ],
      }));
      runInNewContext(match![1], { document: fakeDoc, location: fakeLoc, fetch: fakeFetch, URL, Set });
      await listeners.get('btn')![0]();
      await listeners.get('whole')![0]();
      const nextRules = new URL(assigned).searchParams.get('previewOverride')!.split(',');
      expect(nextRules).toEqual(['my.pkg.sub.card:d-2', 'my.pkg.sub:d-6', '@acme/shop.forms/pay:d-3', 'my.pkg:d-9']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('serveDrafts emits known palettes with 0 drafts and MENU select[data-block] preserves my.pkg.sub:d-6', async () => {
    const grant = await signViewGrant(
      { sub: 'owner-1', via: 'oidc', login: 'owner' },
      'template.mosetta.link',
      { previewToken: null, override: '*', resource: null },
      SECRET,
      NOW,
      3600,
    );
    vi.useFakeTimers({ now: NOW });
    let injected = '';
    vi.stubGlobal('HTMLRewriter', class {
      on(_sel: string, handlers: { element(el: { append(s: string): void }): void }) {
        handlers.element({
          append: (s: string) => {
            injected += s;
          },
        });
        return { transform: (r: Response) => r };
      }
    });
    try {
      const draftsRes = await serveDrafts(
        new Request('https://template.mosetta.link/__mosetta__/preview/drafts', {
          headers: { cookie: `mosetta-look=${encodeURIComponent(grant)}` },
        }),
        [
          { name: 'pkg-a', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.test/a/' }, source: 'my.pkg' },
          { name: 'pkg-b', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.test/b/' }, source: 'my.pkg.sub' },
        ],
        SECRET,
        (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === 'https://cdn.test/a/drafts/pool.json') {
            return Promise.resolve(Response.json({
              drafts: [
                { id: 'd-2', version: '1.0.1', blocks: ['sub'] },
                { id: 'd-6', version: '1.0.0', blocks: ['sub'] },
              ],
            }));
          }
          return Promise.resolve(Response.json({ drafts: [] }));
        },
      );
      expect(draftsRes.status).toBe(200);
      const draftsBody = await draftsRes.json() as { palettes: unknown[]; known: string[] };
      expect(draftsBody.known).toEqual(['my.pkg', 'my.pkg.sub']);
      expect(draftsBody.palettes).toHaveLength(1);

      asLooked(
        new Request('https://template.mosetta.link/'),
        new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } }),
      );
      const match = /<script>([\s\S]*)<\/script>/.exec(injected);
      expect(match).not.toBeNull();
      let assigned = '';
      const listeners = new Map<string, (() => Promise<void> | void)[]>();
      const blockSelect = {
        dataset: { palette: 'my.pkg', block: 'sub' },
        value: 'd-2',
        addEventListener: (_e: string, fn: () => void) => listeners.set('block', [fn]),
      };
      const fakePanel = {
        className: '',
        innerHTML: '',
        remove: () => undefined,
        querySelector: () => ({ addEventListener: () => undefined }),
        querySelectorAll: (sel: string) => (sel === 'select[data-block]' ? [blockSelect] : []),
      };
      const fakeButton = { addEventListener: (_e: string, fn: () => Promise<void>) => listeners.set('btn', [fn]) };
      const fakeHost = { innerHTML: '', appendChild: () => undefined, querySelector: () => fakeButton };
      const fakeDoc = {
        querySelector: () => ({ attachShadow: () => fakeHost }),
        createElement: () => fakePanel,
      };
      const fakeLoc = {
        href: 'https://template.mosetta.link/?previewOverride=my.pkg.sub:d-6,my.pkg:d-1',
        assign: (u: string) => {
          assigned = u;
        },
      };
      const fakeFetch = () => Promise.resolve(Response.json(draftsBody));
      runInNewContext(match![1], { document: fakeDoc, location: fakeLoc, fetch: fakeFetch, URL, Set });
      await listeners.get('btn')![0]();
      expect(fakePanel.innerHTML).not.toContain('value="d-6" selected');
      await listeners.get('block')![0]();
      const nextRules = new URL(assigned).searchParams.get('previewOverride')!.split(',');
      expect(nextRules).toEqual(['my.pkg.sub:d-6', 'my.pkg.sub:d-2']);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
