import { describe, expect, it, vi } from 'vitest';
import { providersFor } from '../../host-platform/src/platform/provisioningStores';
import { serveHost } from '../../host-platform/src/host/host';
import type { IHostConfig } from '../../host-platform/src/host/hostConfigTypes';
import type { FactoryGate } from '../../server/src/FactoryGate';
import { StoreConnectors } from '../../stores/src/stores';
import { RESERVED_SUBDOMAINS, subdomainIssue } from '../../tenancy/src/tenancy';
import type { IProjectRecord } from '../../tenancy/src/tenancy';
import { actionBundleFor } from '../../server/src/factory/actionBundle';
import { mergeSiteCatalogs } from '../../server/src/factory/catalogLoader';

const TEMPLATE = [
  { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 'web', url: 'https://content.mosetta.dev/{contentPrefix}' } },
  { name: 'platform-pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/platform/' } },
  { name: 'platform-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.mosetta.dev/projects/platform/' } },
  { name: 'palette-pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.mosetta.dev/projects/{subdomain}/' } },
  { name: 'palette-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://private.mosetta.dev/projects/{subdomain}/' } },
];

describe('PM-0144 & PM-0145 host-platform & tenancy regressions', () => {
  it('PM-0144: reserves "host" subdomain and enables sys: pooling for decentralized @mosetta/* palettes via providersFor', async () => {
    expect(RESERVED_SUBDOMAINS.has('host')).toBe(true);
    expect(subdomainIssue('host')).toBe('reserved by the platform');

    const project: IProjectRecord = {
      id: 'proj_demo',
      subdomain: 'demo-site',
      namespace: 'demo-site',
      status: 'active',
      ready: true,
      mode: 'shared',
      storage: { bucket: null, prefix: 'projects/proj_demo/' },
      palettes: ['@mosetta/editor', '@mosetta/media-library', '@user/host-collision'],
      paletteOwners: {
        '@mosetta/editor': 'editor',
        '@mosetta/media-library': 'media',
        '@user/host-collision': 'host',
      },
      createdAt: '2026-12-26T00:00:00Z',
    };
    const providers = providersFor(TEMPLATE, project);
    expect(providers.some((p) => p.source === 'host')).toBe(false);
    expect(providers.some((p) => p.source === 'editor' && p.store === 'private-code')).toBe(true);

    const editorId = '@mosetta/editor@0.0.170/content/server';
    const mediaId = '@mosetta/media-library@0.0.40/upload/server';
    const files = new Map<string, unknown>([
      ['https://code.mosetta.dev/projects/platform/index.json', { version: 1, palettes: {} }],
      ['https://private.mosetta.dev/projects/platform/index.json', { version: 1, palettes: {} }],
      ['https://code.mosetta.dev/projects/editor/index.json', { version: 1, palettes: { '@mosetta/editor': { latest: '0.0.170', versions: ['0.0.170'] } } }],
      ['https://code.mosetta.dev/projects/editor/@mosetta/editor@0.0.170/manifest.json', { version: 1, pkg: '@mosetta/editor', release: '0.0.170', entities: [] }],
      ['https://private.mosetta.dev/projects/editor/index.json', { version: 1, palettes: { '@mosetta/editor': { latest: '0.0.170', versions: ['0.0.170'] } } }],
      ['https://private.mosetta.dev/projects/editor/@mosetta/editor@0.0.170/manifest.json', {
        version: 1, pkg: '@mosetta/editor', release: '0.0.170', entities: [{ id: editorId, integrity: 'sha256-ed', assets: [], dependencies: [] }],
      }],
      ['https://code.mosetta.dev/projects/media/index.json', { version: 1, palettes: { '@mosetta/media-library': { latest: '0.0.40', versions: ['0.0.40'] } } }],
      ['https://code.mosetta.dev/projects/media/@mosetta/media-library@0.0.40/manifest.json', { version: 1, pkg: '@mosetta/media-library', release: '0.0.40', entities: [] }],
      ['https://private.mosetta.dev/projects/media/index.json', { version: 1, palettes: { '@mosetta/media-library': { latest: '0.0.40', versions: ['0.0.40'] } } }],
      ['https://private.mosetta.dev/projects/media/@mosetta/media-library@0.0.40/manifest.json', {
        version: 1, pkg: '@mosetta/media-library', release: '0.0.40', entities: [{ id: mediaId, integrity: 'sha256-md', assets: [], dependencies: [] }],
      }],
    ]);
    const fetchImpl: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = files.get(url);
      return Promise.resolve(body ? Response.json(body) : new Response(null, { status: 404 }));
    };

    const merged = await mergeSiteCatalogs({
      manager: new StoreConnectors(providers, fetchImpl),
      registry: providers,
      selector: 'demo-site',
      override: null,
    });
    expect(merged).not.toBeNull();
    expect(actionBundleFor(editorId, merged!.snap)?.trustedSystem).toBe(true);
    expect(actionBundleFor(mediaId, merged!.snap)?.trustedSystem).toBe(true);
  });

  it('PM-0145: rejects unauthenticated POST requests carrying ?previewToken= before reaching FactoryGate', async () => {
    const runnerFetch = vi.fn(() => Promise.resolve(Response.json({ ok: true })));
    const runner = { fetch: runnerFetch } as unknown as FactoryGate;
    const config: IHostConfig = {
      projectId: 'proj_demo',
      providerOrigin: 'https://code.mosetta.dev/projects/platform/',
      publicOrigin: 'https://demo.mosetta.dev',
      providers: [],
      editPages: ['/workbench'],
      sessionSecret: 'test-session-secret',
      authOrigin: null,
      people: new Map(),
      loader: null,
      translator: null,
      platformDomain: null,
      preview: {
        issue: () => Promise.reject(new Error('not issuable')),
        open: () => Promise.reject(new Error('not openable')),
        held: () => Promise.resolve(null),
      },
    };

    const actionRes = await serveHost(
      new Request('https://demo.mosetta.dev/api/server-action/@acme/rates@1.0.0/fx/server/getRates?previewToken=1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      config,
      runner,
      undefined,
    );
    expect(actionRes.status).toBe(403);
    expect(runnerFetch).not.toHaveBeenCalled();

    const endpointRes = await serveHost(
      new Request('https://demo.mosetta.dev/api/rates?previewToken=1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      config,
      runner,
      undefined,
    );
    expect(endpointRes.status).toBe(403);
    expect(runnerFetch).not.toHaveBeenCalled();
  });
});
