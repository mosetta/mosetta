import { createHash } from 'node:crypto';
import { MEDIA_LIST_PATH } from '@mosetta/content/media';
import type { IMediaListResult } from '@mosetta/content/media';
import { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  AccessPassVerifier,
  IdentitySessionManager,
} from '@mosetta/identity';
import {
  MEDIA_BINDING_COLUMNS,
  SqlIdentitySessions,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  mediaBindingValues,
  mediaStorageFingerprint,
} from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { describe, expect, it } from 'vitest';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import {
  PortableMediaRuntime,
  hostMediaPath,
  mediaDisplayNameOf,
} from '../src/media';
import type { IMediaStorageBackend, IMediaStorageBinding } from '../src/media';

function wrapCountingDb(inner: ISqlDatabase): { db: ISqlDatabase; queries: () => number; reset: () => void } {
  let count = 0;
  const db: ISqlDatabase = {
    prepare(sql: string) {
      const stmt = inner.prepare(sql);
      const wrapStmt = (s: typeof stmt): typeof stmt => ({
        bind: (...values: unknown[]) => wrapStmt(s.bind(...values)),
        first: async <T = Record<string, unknown>>() => {
          count += 1;
          return s.first<T>();
        },
        all: async <T = Record<string, unknown>>() => {
          count += 1;
          return s.all<T>();
        },
        run: async () => {
          count += 1;
          return s.run();
        },
      });
      return wrapStmt(stmt);
    },
    async batch(statements) {
      count += 1;
      return inner.batch(statements);
    },
  };
  return {
    db,
    queries: () => count,
    reset: () => {
      count = 0;
    },
  };
}

async function seedProjectWithMedia(
  raw: ReturnType<typeof migrated>,
  db: ISqlDatabase,
  subdomain: string,
  ownerLogin: string,
  count: number,
  options: { publishEven?: boolean } = {},
) {
  const registry = new SqlRegistry(db);
  const owner = await registry.signIn({ issuer: 'https://oidc.example', subject: `sub-${ownerLogin}`, login: ownerLogin });
  await registry.setProjectLimit(owner, 5);
  const created = await registry.create({ subdomain, owner });
  if (!created.ok) throw new Error('expected project');
  const projectId = created.project.id;
  await registry.setStatus(projectId, 'active');
  raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(projectId);

  const catalogues = new SqlProjectResourceCatalogues(db);
  const sourceKey = createHash('sha256').update(subdomain).digest('hex');
  const initial = await catalogues.source(projectId);
  await catalogues.bindSource(projectId, initial.sourceGeneration, sourceKey);
  const bound = await catalogues.source(projectId);

  const physical = {
    projectId,
    profileId: 'list-test',
    endpoint: 'https://memory.invalid/',
    privateBucket: 'priv',
    privatePrefix: `${subdomain}/`,
    publicBucket: 'pub',
    publicPrefix: `${subdomain}/`,
    publicBase: `https://cdn.invalid/${subdomain}/`,
  };
  const binding = { ...physical, bindingId: crypto.randomUUID(), physicalFingerprint: await mediaStorageFingerprint(physical) };
  raw.prepare(`INSERT INTO project_media_storage_bindings(${MEDIA_BINDING_COLUMNS},created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,0)`)
    .run(...mediaBindingValues(binding));

  const seeded: { resourceId: string; incarnation: string; sha256: string; name: string; published: boolean }[] = [];
  for (let i = 0; i < count; i += 1) {
    const resourceId = crypto.randomUUID();
    const incarnation = crypto.randomUUID();
    const name = `img-${String(i).padStart(3, '0')}.png`;
    const finalKey = `media/2026/12/m4abc${i}-${name}`;
    const sha256 = createHash('sha256').update(`${subdomain}-${i}`).digest('hex');
    raw.prepare(
      `INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, scope_id, incarnation, access_version, state)
       VALUES (?, ?, 'media', ?, 'common', ?, 1, 'live')`,
    ).run(projectId, resourceId, finalKey, incarnation);
    raw.prepare(
      `INSERT INTO media_saved_resources (project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation, saved_key, saved_version, sha256, size, content_type, md5, final_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'v1', ?, 1024, 'image/png', NULL, ?)`,
    ).run(projectId, resourceId, incarnation, crypto.randomUUID(), sourceKey, bound.sourceGeneration, `__mosetta_media__/saved/${resourceId}`, sha256, finalKey);
    const published = Boolean(options.publishEven && i % 2 === 0);
    if (published) {
      raw.prepare(
        `INSERT INTO media_resource_publications (project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state)
         VALUES (?, ?, ?, ?, 'd', ?, 'pv1', 'rd1', 'published')`,
      ).run(projectId, resourceId, incarnation, crypto.randomUUID(), `https://cdn.invalid/${subdomain}/${finalKey}`);
    }
    seeded.push({ resourceId, incarnation, sha256, name, published });
  }
  return { projectId, owner, seeded };
}

function createNoopBackend(): IMediaStorageBackend {
  return {
    open: (source, _providers, binding) => Promise.resolve({
      storage: {
        bindingId: binding.bindingId,
        physicalFingerprint: binding.physicalFingerprint,
        projectId: source.project.id,
        sourceKey: source.sourceKey!,
        sourceGeneration: source.sourceGeneration,
        publicUrl: (finalKey: string) => `https://cdn.invalid/${finalKey}`,
        discardExpired: async () => {},
        issue: () => Promise.reject(new Error('not used')),
        inspectStage: () => Promise.reject(new Error('not used')),
        save: () => Promise.reject(new Error('not used')),
        inspectSaved: () => Promise.reject(new Error('not used')),
        publishCopy: () => Promise.reject(new Error('not used')),
        read: () => Promise.reject(new Error('not used')),
      } satisfies IMediaStorageBinding,
    }),
  };
}

describe('MediaListWorkflow & SqlMediaListing (PM-0005)', () => {
  it('recognizes MEDIA_LIST_PATH and extracts clean display filenames', () => {
    expect(hostMediaPath(MEDIA_LIST_PATH)).toBe(true);
    expect(mediaDisplayNameOf('media/2026/12/m4abc-hero-banner.png')).toBe('hero-banner.png');
    expect(mediaDisplayNameOf('media/2026/12/plain.webp')).toBe('plain.webp');
  });

  it('lists media in O(1) SQL queries (2 vs 35 assets), isolates projects, and filters by sha256', async () => {
    const raw = migrated();
    const baseDb = d1Like(raw);
    const counted = wrapCountingDb(baseDb);

    const small = await seedProjectWithMedia(raw, baseDb, 'small-site', 'alice', 2, { publishEven: true });
    const large = await seedProjectWithMedia(raw, baseDb, 'large-site', 'bob', 35, { publishEven: true });

    const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const privateKey = { ...(await crypto.subtle.exportKey('jwk', generated.privateKey)), alg: 'ES256', kid: 'k1' };
    const keys = new AccessKeyRepository({ keys: [privateKey] }, 'k1');
    const policy = new AccessPassPolicy({ issuer: 'https://auth.example', audience: 'mosetta:media' });
    const manager = new IdentitySessionManager(policy, keys, new SqlIdentitySessions(baseDb));
    const alicePass = await manager.open({ personId: small.owner.id, kind: 'session', label: 'cli' });
    const bobPass = await manager.open({ personId: large.owner.id, kind: 'session', label: 'cli' });
    const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()));

    const runtime = new PortableMediaRuntime({
      database: counted.db,
      backend: createNoopBackend(),
      permissions: new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })), Date.now, 0),
      verifier: () => ({ ttlMs: 60_000, verifier }),
      providers: () => [
        { name: 'pub', source: 'host', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://cdn.invalid/' } },
      ],
      previewKey: 'preview-key',
    });

    // Unauthenticated list request is rejected
    const unauth = await runtime.createController(small.projectId).fetch(
      new Request(`https://small.invalid${MEDIA_LIST_PATH}`, { method: 'POST', body: '{}' }),
    );
    expect(unauth.status).toBe(401);

    // Measure SQL query count for 2 assets
    counted.reset();
    const resSmall = await runtime.createController(small.projectId).fetch(
      new Request(`https://small.invalid${MEDIA_LIST_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${alicePass.accessToken}` },
        body: '{}',
      }),
    );
    expect(resSmall.status).toBe(200);
    const smallBody = await resSmall.json() as IMediaListResult;
    const queriesFor2 = counted.queries();
    expect(smallBody.items).toHaveLength(2);
    expect(smallBody.items[0].published).toBe(true);
    expect(smallBody.items[0].publicUrl).toContain('https://cdn.invalid/small-site/');
    expect(smallBody.items[1].published).toBe(false);
    expect(smallBody.items[1].publicUrl).toBeUndefined();

    // Measure SQL query count for 35 assets — MUST equal queriesFor2 (strictly O(1) SQL!)
    counted.reset();
    const resLarge = await runtime.createController(large.projectId).fetch(
      new Request(`https://large.invalid${MEDIA_LIST_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bobPass.accessToken}` },
        body: '{}',
      }),
    );
    expect(resLarge.status).toBe(200);
    const largeBody = await resLarge.json() as IMediaListResult;
    const queriesFor35 = counted.queries();
    expect(largeBody.items).toHaveLength(35);
    expect(queriesFor35).toBe(queriesFor2);

    // Cross-project isolation: Alice cannot see Bob's project media
    const crossProject = await runtime.createController(large.projectId).fetch(
      new Request(`https://large.invalid${MEDIA_LIST_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${alicePass.accessToken}` },
        body: '{}',
      }),
    );
    expect(crossProject.status).toBe(200);
    const crossBody = await crossProject.json() as IMediaListResult;
    expect(crossBody.items).toHaveLength(0);

    // Exact sha256 filter returns only the matching asset
    const target = large.seeded[12];
    const filtered = await runtime.createController(large.projectId).fetch(
      new Request(`https://large.invalid${MEDIA_LIST_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bobPass.accessToken}` },
        body: JSON.stringify({ sha256: target.sha256 }),
      }),
    );
    expect(filtered.status).toBe(200);
    const filteredBody = await filtered.json() as IMediaListResult;
    expect(filteredBody.items).toHaveLength(1);
    expect(filteredBody.items[0].resourceId).toBe(target.resourceId);
    expect(filteredBody.items[0].name).toBe(target.name);
  });
});
