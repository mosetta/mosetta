import { describe, expect, it } from 'vitest';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import { MemoryRegistry } from '@mosetta/tenancy';
import { writeSnapshot } from '../src/palettes/paletteSources';
import { apiPaletteProject, intoTarget, resolveOwnNamespacePaletteOwner } from '../src/platform/apiAuth';
import { serveApi } from '../src/platform/apiHost';
import type { IApiHost, IPublishTarget } from '../src/platform/apiConfig';

async function setupProjects() {
  const registry = new MemoryRegistry({
    people: [
      { id: 'u_op', via: 'github', login: 'operator', email: 'op@example.test' },
      { id: 'u_docs', via: 'github', login: 'docs-dev', email: 'docs@example.test' },
      { id: 'u_tenant', via: 'github', login: 'tenant', email: 'tenant@example.test' },
    ],
  });
  const cabinet = await registry.create({
    subdomain: 'cab-site',
    namespace: 'cabinet',
    owner: { id: 'u_op', via: 'github', login: 'operator' },
    status: 'active',
    newcomerLimit: 5,
  });
  const docs = await registry.create({
    subdomain: 'docs-site',
    namespace: 'docs',
    owner: { id: 'u_op', via: 'github', login: 'operator' },
    status: 'active',
    newcomerLimit: 5,
  });
  const acme = await registry.create({
    subdomain: 'acme',
    namespace: 'acme',
    owner: { id: 'u_tenant', via: 'github', login: 'tenant' },
    status: 'active',
    newcomerLimit: 5,
  });
  if (!cabinet.ok || !docs.ok || !acme.ok) throw new Error('expected projects to be created');
  // docs has already published @mosetta/docs, but never registered the bare 'docs' palette.
  const ensured = await registry.ensurePalette(docs.project.id, '@mosetta/docs', undefined, { allowPlatformReserved: true });
  if (!ensured.ok) throw new Error('expected @mosetta/docs to be registered');
  return { registry, cabinet: cabinet.project, docs: docs.project, acme: acme.project };
}

function makeCaller(userId: string, projectId: string, permissions: readonly string[]): IIdentityRequestCaller {
  return {
    proof: {
      kind: 'delegated',
      personId: userId,
      sessionId: 's_1',
      tokenId: 't_1',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      via: ['service:ins_1'],
    },
    person: { id: userId, via: 'github', login: userId },
    current: {
      kind: 'delegated',
      personId: userId,
      sessionId: 's_1',
      tokenId: 't_1',
      projectId,
      scopeIds: ['common'],
      cacheable: true,
      expiresAtMs: Date.now() + 3600_000,
      may: permissions.map((permission) => ({ projectId, permission, scopeId: '*' })),
    },
  };
}

function makeHost(
  registry: MemoryRegistry,
  cabinetId: string,
  callerFor: (projectId: string) => Promise<IIdentityRequestCaller>,
): IApiHost {
  return {
    identity: {
      person: () => Promise.resolve({ id: 'u_docs', via: 'github', login: 'docs-dev' }),
      caller: callerFor,
      forward: () => Promise.reject(new Error('unexpected forward')),
      bindInvocation: () => Promise.reject(new Error('unexpected bindInvocation')),
      sites: () => Promise.resolve([]),
    },
    registry,
    cabinetProjectId: cabinetId,
    operatorPermission: '@mosetta/platform.operate',
    targets: new Map(),
    fullIdOf: () => Promise.resolve('@mosetta/api@0.0.1/code/server'),
    run: () => Promise.resolve(Response.json({ ok: true })),
    paletteTarget: async (brand, projectHint) => {
      const project = await apiPaletteProject(registry, brand, projectHint);
      if (!project) return null;
      return {
        name: `palettes/${brand}`,
        palette: brand,
        ...(projectHint ? { project: projectHint } : {}),
        providers: [],
        requireClean: false,
      };
    },
    sourcesOf: () => Promise.resolve({
      get: () => Promise.resolve(new Response(null, { status: 404 })),
      put: () => Promise.resolve(new Response(null, { status: 200 })),
      finish: () => Promise.resolve(),
      abandon: () => Promise.resolve(),
    }),
    templateOf: (brand) => Promise.resolve({ 'package.json': JSON.stringify({ name: brand, version: '0.0.1' }) }),
  };
}

describe('reserved own-namespace palette authorization', () => {
  it('resolves a reserved project own namespace with or without a matching project hint, but rejects foreign hints', async () => {
    const { registry, docs } = await setupProjects();

    expect((await resolveOwnNamespacePaletteOwner(registry, 'docs'))?.id).toBe(docs.id);
    expect((await resolveOwnNamespacePaletteOwner(registry, 'docs', 'docs'))?.id).toBe(docs.id);
    expect((await resolveOwnNamespacePaletteOwner(registry, 'docs', 'docs-site'))?.id).toBe(docs.id);
    expect(await resolveOwnNamespacePaletteOwner(registry, 'docs', 'acme')).toBeNull();
    expect(await resolveOwnNamespacePaletteOwner(registry, '@mosetta/docs', 'docs')).toBeNull();

    expect((await apiPaletteProject(registry, 'docs'))?.id).toBe(docs.id);
    expect((await apiPaletteProject(registry, 'docs', 'docs-site'))?.id).toBe(docs.id);
    expect(await apiPaletteProject(registry, 'docs', 'acme')).toBeNull();
  });

  it('allows a delegated project-scoped caller with code.edit to read sources of its reserved own namespace', async () => {
    const { registry, cabinet, docs } = await setupProjects();
    let cabinetChecked = false;
    const host = makeHost(registry, cabinet.id, (projectId) => {
      if (projectId === cabinet.id) {
        cabinetChecked = true;
        return Promise.reject(new IdentityError('FORBIDDEN'));
      }
      if (projectId === docs.id) return Promise.resolve(makeCaller('u_docs', docs.id, ['code.edit']));
      return Promise.reject(new IdentityError('FORBIDDEN'));
    });

    const response = await serveApi(new Request('https://api.example.test/v1/palettes/docs/sources'), host);
    expect(response.status).toBe(200);
    expect(cabinetChecked).toBe(false);
    const body = await response.json() as { snapshot: number | null; files: Record<string, string> };
    expect(body.snapshot).toBeNull();
    expect(body.files['package.json']).toContain('"name":"docs"');
  });

  it('rejects a caller on docs without code.edit and rejects foreign tenants targeting docs or other reserved brands', async () => {
    const { registry, cabinet, docs, acme } = await setupProjects();

    const contentOnlyHost = makeHost(registry, cabinet.id, (projectId) => (
      projectId === docs.id
        ? Promise.resolve(makeCaller('u_docs', docs.id, ['content.edit']))
        : Promise.reject(new IdentityError('FORBIDDEN'))
    ));
    const contentOnlyRes = await serveApi(new Request('https://api.example.test/v1/palettes/docs/sources'), contentOnlyHost);
    expect(contentOnlyRes.status).toBe(403);

    const tenantHost = makeHost(registry, cabinet.id, (projectId) => (
      projectId === acme.id
        ? Promise.resolve(makeCaller('u_tenant', acme.id, ['code.edit', 'code.release']))
        : Promise.reject(new IdentityError('FORBIDDEN'))
    ));
    const foreignOnDocs = await serveApi(new Request('https://api.example.test/v1/palettes/docs/sources'), tenantHost);
    expect(foreignOnDocs.status).toBe(403);

    const foreignHintTarget: IPublishTarget = {
      name: 'palettes/docs',
      palette: 'docs',
      project: 'acme',
      providers: [],
      requireClean: false,
    };
    await expect(intoTarget(tenantHost, foreignHintTarget, 'code.edit')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const nonOpDocsHost = makeHost(registry, cabinet.id, (projectId) => (
      projectId === docs.id
        ? Promise.resolve(makeCaller('u_docs', docs.id, ['code.edit', 'code.release']))
        : Promise.reject(new IdentityError('FORBIDDEN'))
    ));
    const unownedReservedTarget: IPublishTarget = {
      name: 'palettes/blog',
      palette: 'blog',
      project: 'docs',
      providers: [],
      requireClean: false,
    };
    await expect(intoTarget(nonOpDocsHost, unownedReservedTarget, 'code.edit')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const newMosettaScopeTarget: IPublishTarget = {
      name: 'palettes/@mosetta/custom',
      palette: '@mosetta/custom',
      project: 'docs',
      providers: [],
      requireClean: false,
    };
    await expect(intoTarget(nonOpDocsHost, newMosettaScopeTarget, 'code.edit')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('serializes multi-file blob writes in writeSnapshot so single-step Project I/O stores never collide', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const keys: string[] = [];
    const store = {
      get: () => Promise.resolve(new Response(null, { status: 404 })),
      put: async (key: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        keys.push(key);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return new Response(null, { status: 200, headers: { etag: '"e1"' } });
      },
    };
    const result = await writeSnapshot(store, {
      base: null,
      start: { 'package.json': '{"name":"docs"}', 'tsconfig.json': '{}' },
      write: {
        'tiles/gleb/gleb.component.tsx': 'export default function Gleb() { return null; }',
        'tiles/gleb/gleb.styles.css': '.gleb { display: block; }',
      },
      by: 'github:andrey',
    }, 'docs');
    expect(result.ok).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(keys.filter((key) => key.startsWith('sources/blobs/'))).toHaveLength(4);
    expect(keys.at(-1)).toBe('sources/docs/head.json');
  });
});
