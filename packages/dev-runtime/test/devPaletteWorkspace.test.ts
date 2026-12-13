import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IContentMutationTarget } from '@mosetta/content';
import { entityArtifactPath } from '@mosetta/core/naming';
import { connectorsFromSingleOrigin } from '@mosetta/stores';
import { describe, expect, it, vi } from 'vitest';
import { MOSETTA_RELEASE_CATALOG } from '../../host-platform/src/palettes/externalCatalog';
import { createMemoryDevRuntime } from '../src/dev-runtime';
import { openDevPaletteWorkspace } from '../src/devPaletteWorkspace';

const EXTERNAL = '/__mosetta__/distributions/external';
const POLICY = '/__mosetta__/distributions/capabilities';
const PALETTE = '@acme/demo';
const VERSION = '1.0.0';
const TILE = `${PALETTE}@${VERSION}/demo/component`;
const MODULE = `${PALETTE}@${VERSION}/demo/server`;
const SOURCE = `${MOSETTA_RELEASE_CATALOG}test-palette/`;

function manifest(entities: readonly unknown[]): string {
  return JSON.stringify({ version: 1, pkg: PALETTE, release: VERSION, entities });
}

const integrityOf = (text: string): string => `sha256-${createHash('sha256').update(text).digest('base64')}`;

function simulatedCatalog() {
  const browser = '/* public component */';
  const server = 'export default { fetch() { return Response.json({ ok: true }); } };';
  const artifact = entityArtifactPath(TILE)!;
  const catalog = new Map<string, string>([
    ['index.json', JSON.stringify({ version: 1, palettes: { [PALETTE]: { latest: VERSION, versions: [VERSION] } } })],
    [`${PALETTE}@${VERSION}/manifest.json`, manifest([{ id: TILE, integrity: integrityOf(browser) }])],
    [`private/${PALETTE}@${VERSION}/manifest.json`, manifest([{
      id: MODULE, integrity: integrityOf(server), offers: { handlers: [], actions: [{ name: 'read', capabilities: ['content.read'] }] },
    }])],
    [artifact, browser],
    [`private/${entityArtifactPath(MODULE)}`, server],
  ]);
  let online = true;
  const fetchCatalog: typeof fetch = (input, init) => {
    const url = new Request(input, init).url;
    const object = online && url.startsWith(SOURCE) ? catalog.get(url.slice(SOURCE.length)) : undefined;
    return Promise.resolve(object === undefined ? new Response(null, { status: 404 }) : new Response(object));
  };
  return { fetchCatalog, offline: () => {
    online = false;
  } };
}

describe('dev palette workspace', () => {
  it('applies imported disabled distributions only when first opening the workspace', async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'mosetta-archive-palettes-'));
    const origin = 'http://dev.mosetta.local';
    const profile = { stateDir, root: 'a'.repeat(64), bootstrap: 'b'.repeat(96), expiresAtMs: Date.now() + 60_000 };
    const distributions = new URL('/__mosetta__/distributions', origin);
    const providers = connectorsFromSingleOrigin(origin);
    const fetchCatalog: typeof fetch = () => Promise.resolve(Response.json({ version: 1, palettes: {} }));
    try {
      const workspace = await openDevPaletteWorkspace(profile, [PALETTE]);
      try {
        const request = await workspace.palette.request(origin, providers, fetchCatalog);
        expect(request.disabled).toEqual([PALETTE]);
        const changed = await request.serve(new Request(distributions, {
          method: 'PUT', headers: { origin }, body: JSON.stringify({ disabled: [] }),
        }), true);
        expect(changed?.status).toBe(200);
      } finally {
        workspace.close();
      }
      const reopened = await openDevPaletteWorkspace(profile, [PALETTE]);
      try {
        expect((await reopened.palette.request(origin, providers, fetchCatalog)).disabled).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('pins an external release, boots its action offline, and revokes a required grant from the Workbench doors', async () => {
    const { fetchCatalog, offline } = simulatedCatalog();
    vi.stubGlobal('fetch', fetchCatalog);
    const key = 'b'.repeat(96);
    const emptyIndex = JSON.stringify({ version: 1, palettes: {} });
    const editorRoot = '@mosetta/editor@0.0.129/page/component';
    const runtime = await createMemoryDevRuntime({
      files: {
        'private/index.json': emptyIndex,
        'public/index.json': JSON.stringify({ version: 1, palettes: { '@mosetta/editor': { latest: '0.0.129', versions: ['0.0.129'] } } }),
        'public/@mosetta/editor@0.0.129/manifest.json': JSON.stringify({
          version: 1, pkg: '@mosetta/editor', release: '0.0.129',
          entities: [{ id: editorRoot, reference: { namespace: '@mosetta/editor', name: 'page', type: 'component', version: '0.0.129' } }],
        }),
      },
      contentProfile: { bootstrap: key, expiresAtMs: Date.now() + 60_000, root: 'a'.repeat(64) },
    });
    try {
      expect((await runtime.fetch(EXTERNAL)).status).toBe(403);
      const login = await runtime.fetch(`/__mosetta__/dev/session?key=${key}`, { redirect: 'manual' });
      expect(login.status).toBe(303);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      const headers = { cookie, origin: runtime.origin, 'content-type': 'application/json' };
      const command = (path: string, method: string, payload: Record<string, unknown> = {}) => runtime.fetch(path, {
        method, headers, ...(method === 'GET' ? {} : { body: JSON.stringify(payload) }),
      });
      const release = { url: SOURCE, palette: PALETTE, version: VERSION };
      const inspect = await command(EXTERNAL, 'POST', { operation: 'inspect', ...release });
      expect(inspect.status, await inspect.clone().text()).toBe(200);
      const reviewed = await inspect.json() as { integrity: string };
      const install = await command(EXTERNAL, 'POST', { ...release, integrity: reviewed.integrity });
      expect(install.status, await install.clone().text()).toBe(201);
      const { host } = await install.json() as { host: { id: string } };
      const settings = POLICY + '?' + new URLSearchParams({ palette: PALETTE, version: VERSION, source: `ext/${host.id}` }).toString();
      const patch = { id: host.id, allowServerActions: true };
      expect((await command(EXTERNAL, 'PATCH', patch)).status).toBe(409);
      offline();
      const contentCommand = (operation: string, input: Record<string, unknown>) => command('/__mosetta__/content/commands', 'POST', {
        action: operation, input,
      });
      const create = await contentCommand('create', {
        kind: 'pages', name: 'externalDraft', scopeId: 'common',
        document: { id: 'externalDraft', pattern: '/external-draft', reference: '@mosetta/editor@0.0.127/page', children: [
          { id: 'externalTile', reference: `${PALETTE}@${VERSION}/demo`, children: [] },
        ] },
      });
      const draft = await create.json() as { ok: boolean; draftId: string; target: IContentMutationTarget };
      expect(draft.ok).toBe(true);
      const publish = await contentCommand('publish', { target: draft.target, draftId: draft.draftId });
      expect(await publish.json()).toMatchObject({ ok: true, live: 1 });
      const matrix = await command(settings, 'GET');
      expect(await matrix.json()).toMatchObject({ owner: true, revision: 0, capabilities: [
        { name: 'content.read', required: true, granted: false, needsConsent: true },
      ] });
      const consent = await command(settings, 'PATCH', { revision: 0, granted: ['content.read'] });
      expect(consent.status, await consent.clone().text()).toBe(200);
      expect((await command(EXTERNAL, 'PATCH', patch)).status).toBe(200);
      const actionPath = `/api/server-action/${MODULE}/read`;
      const action = await command(actionPath, 'POST');
      expect(action.status, await action.clone().text()).toBe(200);
      expect(await action.json()).toEqual({ ok: true });
      expect((await command(settings, 'PATCH', { revision: 1, granted: [] })).status).toBe(200);
      const denied = await command(actionPath, 'POST');
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: 'FORBIDDEN', capability: 'content.read' } });
    } finally {
      await runtime.close();
      vi.unstubAllGlobals();
    }
  });
});
