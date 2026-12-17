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
  SqlMediaLibrary,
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
        ...s,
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
    const huge = await seedProjectWithMedia(raw, baseDb, 'huge-site', 'alice', 235, { publishEven: true });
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

    const library = (project: string, token: string, input: object) => runtime.createController(project).fetch(
      new Request('https://project.invalid/__mosetta__/media/library', {
        method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(input),
      }),
    );
    const call = (input: object) => library(small.projectId, alicePass.accessToken, input);
    const list = { action: 'list' };
    const prepareDocuments = async (site: typeof small) => {
      const { projectId, seeded } = site;
      await new SqlMediaLibrary(baseDb).index(projectId, [
        { blobKey: 'both', refs: seeded.slice(0, 2) },
        { blobKey: 'private', refs: [seeded[1]] },
        { blobKey: 'public', refs: [seeded[0]] },
      ]);
      for (let i = 0; i < seeded.length; i++) {
        const name = `page-${i}`;
        raw.prepare('INSERT INTO resource_ownership VALUES (?, ?, \'pages\', ?, ?, \'common\', 1, \'live\')')
          .run(projectId, name, `pages/${name}`, crypto.randomUUID());
        raw.prepare(`INSERT INTO project_content_entities(project_id, resource_id, kind, name, live_rev)
          VALUES (?, ?, 'pages', ?, 1)`).run(projectId, name, name);
        raw.prepare(`INSERT INTO project_content_versions(project_id, resource_id, rev, status, blob_key, blob_sha256, created_at_ms)
          VALUES (?, ?, 1, 'published', 'public', 'sha', 1)`).run(projectId, name);
        raw.prepare(`INSERT INTO project_content_drafts(project_id,resource_id,draft_id,seq,blob_key,blob_sha256,updated_at_ms)
          VALUES (?,?,'main',1,?,'sha',2)`).run(projectId, name, i ? 'private' : 'both');
      }
    };
    await prepareDocuments(small);
    await prepareDocuments(large);
    await prepareDocuments(huge);
    counted.reset();
    const first = await call(list);
    expect(first.status).toBe(200);
    const before = counted.queries();
    counted.reset();
    const many = await library(large.projectId, bobPass.accessToken, list);
    expect(many.status).toBe(200);
    expect(counted.queries()).toBe(before);
    expect((await many.json()).items[1].usages).toHaveLength(35);
    counted.reset();
    const hugePass = await manager.open({ personId: huge.owner.id, kind: 'session', label: 'cli' });
    const beyondChunk = await library(huge.projectId, hugePass.accessToken, list);
    expect(beyondChunk.status).toBe(200);
    expect(counted.queries()).toBe(before);
    expect((await beyondChunk.json()).items[1].usages).toHaveLength(235);
    const [photo, draft] = (await first.json()).items;
    expect(photo).toMatchObject({ published: true, inUse: true });
    expect(photo.usages[0]).toMatchObject({ key: 'page-0', draft: true, published: true });
    expect(draft).toMatchObject({ inUse: true, published: false, historical: false });
    expect(draft.usages).toHaveLength(2);
    expect(await (await library(small.projectId, bobPass.accessToken, list)).json()).toEqual({ items: [], totalCount: 0, nextCursor: null });
    const asset = { resourceId: draft.resourceId, incarnation: draft.incarnation };
    const edit = { action: 'edit', ...asset, metadata: { title: 'Winter', description: 'First snow' } };
    expect((await library(small.projectId, bobPass.accessToken, edit)).status).toBe(403);
    expect(await (await call(edit)).json()).toEqual({ ok: true });
    const renamed = (await (await call(list)).json()).items[1];
    expect(renamed).toMatchObject({ ...edit.metadata, originalName: draft.name, reference: draft.reference });
    const remove = { action: 'delete', ...asset };
    const blocked = await call(remove);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: 'MEDIA_IN_USE' }, usages: draft.usages });
    raw.prepare('DELETE FROM project_content_drafts WHERE project_id=?').run(small.projectId);
    // A project owner using a common-only token must not learn a restricted prefab name.
    raw.prepare(`INSERT INTO project_scopes(project_id,id,title,title_key,created_at)
      VALUES (?,'internal','Internal','internal','2026-01-01')`).run(small.projectId);
    raw.prepare(`INSERT INTO resource_ownership VALUES
      (?,'secret','prefabs','prefabs/unlisted','private-prefab','internal',1,'live')`).run(small.projectId);
    raw.prepare(`INSERT INTO project_content_entities(project_id,resource_id,kind,name)
      VALUES (?,'secret','prefabs','unlisted')`).run(small.projectId);
    raw.prepare(`INSERT INTO project_content_drafts(project_id,resource_id,draft_id,seq,blob_key,blob_sha256,updated_at_ms)
      VALUES (?,'secret','main',1,'private','sha',3)`).run(small.projectId);
    const limited = await manager.open({ personId: small.owner.id, kind: 'program', label: 'common', grant: {
      id: 'common-only', ceiling: ['content.read', 'content.delete'].map((permission) => ({
        projectId: small.projectId, scopeId: 'common', permission,
      })),
    } });
    const masked = await library(small.projectId, limited.accessToken, list);
    expect((await masked.json()).items[1]).toMatchObject({ inUse: true, usages: [] });
    const refused = await library(small.projectId, limited.accessToken, remove);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: 'MEDIA_IN_USE' }, usages: [] });
    expect(await (await call(remove)).json()).toMatchObject({ usages: [{ kind: 'prefabs', key: 'unlisted' }] });
    raw.prepare('DELETE FROM project_content_drafts WHERE project_id=?').run(small.projectId);
    expect((await call({ action: 'delete', resourceId: photo.resourceId, incarnation: photo.incarnation })).status).toBe(409);
    raw.prepare(`INSERT INTO project_content_versions(project_id, resource_id, rev, status, blob_key, blob_sha256, created_at_ms)
      VALUES (?, 'page-0', 2, 'archived', 'private', 'sha', 1)`).run(small.projectId);
    expect((await (await call(list)).json()).items[1]).toMatchObject({ historical: true, inUse: false, usages: [] });
    expect(await (await call(remove)).json()).toEqual({ ok: true });
    expect((await (await call(list)).json()).items).toHaveLength(1);
    expect(raw.prepare('SELECT deleted_at FROM media_library WHERE resource_id=?').get(draft.resourceId)?.deleted_at).toBeGreaterThan(0);
    expect(() => raw.prepare(`INSERT INTO project_content_drafts(project_id,resource_id,draft_id,seq,blob_key,blob_sha256,updated_at_ms)
      VALUES (?,'page-0','main',1,'private','sha',3)`).run(small.projectId)).toThrow('media reference deleted');
  });
});
