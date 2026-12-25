import { describe, expect, it } from 'vitest';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import {
  createDevTwinPort,
  DEV_TWIN_CODE_PREFIX,
  DEV_TWIN_PATH,
  handleDevTwin,
} from '../src/platform/devTwinHttp';
import { SITE_WORD_RE } from '../src/platform/frontDoor';

const PROJECT: IProjectRecord = {
  id: 'proj_demo',
  subdomain: 'demo',
  namespace: 'demo',
  status: 'active',
  mode: 'shared',
  storage: { bucket: null, prefix: 'projects/demo/' },
  palettes: ['@mosetta/editor', '@mosetta/ui-kit-react', 'demo', '@mosetta/assistant'],
  paletteOwners: {
    '@mosetta/editor': 'editor',
    '@mosetta/ui-kit-react': 'ui-kit',
    demo: 'demo',
    '@mosetta/assistant': 'assistant',
  },
  servedPalettes: ['@mosetta/assistant'],
  disabledDistributions: ['@mosetta/blog-kit'],
  publicOrigin: 'https://demo.mosetta.link',
  createdAt: '2026-12-25T00:00:00.000Z',
  ready: true,
};

const PROVIDERS: readonly IStoreConnector[] = [
  {
    name: 'editor-pub',
    store: 'public-code',
    intent: 'read',
    source: 'editor',
    palettes: ['@mosetta/editor'],
    connector: { transport: 'web', url: 'https://code.mosetta.link/projects/editor/' },
  },
  {
    name: 'editor-priv',
    store: 'private-code',
    intent: 'read',
    source: 'editor',
    palettes: ['@mosetta/editor'],
    connector: { transport: 'web', url: 'https://private-code.internal/projects/editor/' },
  },
  {
    name: 'uikit-pub',
    store: 'public-code',
    intent: 'read',
    source: 'ui-kit',
    palettes: ['@mosetta/ui-kit-react'],
    connector: { transport: 'web', url: 'https://code.mosetta.link/projects/ui-kit/' },
  },
  {
    name: 'demo-pub',
    store: 'public-code',
    intent: 'read',
    source: 'demo',
    palettes: ['demo'],
    connector: { transport: 'web', url: 'https://code.mosetta.link/projects/demo/' },
  },
  {
    name: 'demo-priv',
    store: 'private-code',
    intent: 'read',
    source: 'demo',
    palettes: ['demo'],
    connector: { transport: 'web', url: 'https://private-code.internal/projects/demo/' },
  },
];

describe('devTwinHttp read-only snapshot and private code proxy', () => {
  it('returns connected palettes, served services, and secret names (never values) on GET', async () => {
    const port = createDevTwinPort({
      project: PROJECT,
      providers: PROVIDERS,
      origin: 'https://demo.mosetta.link',
      publicOrigin: 'https://demo.mosetta.link',
      platformOrigin: 'https://platform.mosetta.link',
      apiOrigin: 'https://api.mosetta.link',
      defaultServices: [{ brand: '@mosetta/assistant', publisher: 'https://assistant.mosetta.link' }],
      listSecretNames: () => Promise.resolve([
        { scope: '/demo', name: 'STRIPE_KEY' },
        { scope: '/', name: 'SHARED_TOKEN' },
      ]),
    });

    const ownerRes = await handleDevTwin(
      new Request(`https://demo.mosetta.link${DEV_TWIN_PATH}`, { method: 'GET' }),
      port,
      { owner: true, canManageSecrets: true },
    );
    expect(ownerRes.status).toBe(200);
    const body = await ownerRes.json();
    expect(body.version).toBe(1);
    expect(body.site.subdomain).toBe('demo');
    expect(body.disabledDistributions).toEqual(['@mosetta/blog-kit']);
    expect(body.palettes.map((p: { palette: string }) => p.palette)).toEqual([
      '@mosetta/editor',
      '@mosetta/ui-kit-react',
      'demo',
    ]);
    expect(body.servedServices).toEqual([
      { brand: '@mosetta/assistant', publisher: 'https://assistant.mosetta.link' },
    ]);
    expect(body.declaredSecrets).toEqual([
      { scope: '/demo', name: 'STRIPE_KEY' },
      { scope: '/', name: 'SHARED_TOKEN' },
    ]);
    expect(JSON.stringify(body)).not.toContain('secretAccessKey');

    const nonOwnerRes = await handleDevTwin(
      new Request(`https://demo.mosetta.link${DEV_TWIN_PATH}`, { method: 'GET' }),
      port,
      { owner: false, canManageSecrets: false },
    );
    expect((await nonOwnerRes.json()).declaredSecrets).toEqual([]);
  });

  it('rejects non-GET/HEAD methods with 405 and guards private code sources and keys', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url === 'https://private-code.internal/projects/editor/@mosetta/editor@0.0.140/manifest.json') {
        return Promise.resolve(Response.json({ version: 1, pkg: '@mosetta/editor', release: '0.0.140', entities: [] }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    const port = createDevTwinPort({
      project: PROJECT,
      providers: PROVIDERS,
      origin: 'https://demo.mosetta.link',
      publicOrigin: 'https://demo.mosetta.link',
      platformOrigin: 'https://platform.mosetta.link',
      apiOrigin: 'https://api.mosetta.link',
      fetchImpl,
    });

    const postRes = await handleDevTwin(
      new Request(`https://demo.mosetta.link${DEV_TWIN_PATH}`, { method: 'POST' }),
      port,
      { owner: true, canManageSecrets: true },
    );
    expect(postRes.status).toBe(405);

    const okCode = await handleDevTwin(
      new Request(`https://demo.mosetta.link${DEV_TWIN_CODE_PREFIX}editor/@mosetta/editor@0.0.140/manifest.json`),
      port,
      { owner: false, canManageSecrets: false },
    );
    expect(okCode.status).toBe(200);
    expect(await okCode.json()).toMatchObject({ pkg: '@mosetta/editor' });

    // Unconnected source and path traversal must be rejected before any store read
    const blockedSource = await handleDevTwin(
      new Request(`https://demo.mosetta.link${DEV_TWIN_CODE_PREFIX}other-site/index.json`),
      port,
      { owner: true, canManageSecrets: true },
    );
    expect(blockedSource.status).toBe(404);

    const traversal = await handleDevTwin(
      new Request(`https://demo.mosetta.link${DEV_TWIN_CODE_PREFIX}editor/sub/%2e%2e/secrets.json`),
      port,
      { owner: true, canManageSecrets: true },
    );
    expect([400, 404]).toContain(traversal.status);

    const encodedTraversal = await handleDevTwin(
      new Request(`https://demo.mosetta.link${DEV_TWIN_CODE_PREFIX}editor/sub%2f..%2fsecrets.json`),
      port,
      { owner: true, canManageSecrets: true },
    );
    expect(encodedTraversal.status).toBe(404);
    expect(requestedUrls).toEqual([
      'https://private-code.internal/projects/editor/@mosetta/editor@0.0.140/manifest.json',
    ]);
  });

  it('matches cabinet forwarded dev-twin routes in SITE_WORD_RE without accepting traversal', () => {
    expect(SITE_WORD_RE.exec('/__mosetta__/sites/demo/dev-twin')?.[2]).toBe('dev-twin');
    expect(SITE_WORD_RE.exec('/__mosetta__/sites/demo/dev-twin/code/editor/@mosetta/editor@0.0.1/manifest.json')?.[2]).toBe(
      'dev-twin/code/editor/@mosetta/editor@0.0.1/manifest.json',
    );
    expect(SITE_WORD_RE.exec('/__mosetta__/sites/demo/dev-twin/code/editor/%2e%2e/foo')).toBeNull();
  });
});
