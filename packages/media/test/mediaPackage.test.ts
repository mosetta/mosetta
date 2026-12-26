import { createHash } from 'node:crypto';
import {
  mediaReferences,
  MEDIA_COMPLETE_PATH,
  MEDIA_PUBLISH_PATH,
  MEDIA_SHARE_PATH,
  MEDIA_UPLOAD_PATH,
} from '@mosetta/content/media';
import type { IMediaPublished, IMediaSaved, IMediaUploadTicket } from '@mosetta/content/media';
import { FixedCredentialResourceAuthority, MaterializedProjectAuthorization } from '@mosetta/host-platform/authorities';
import { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  AccessPassVerifier,
  CurrentIdentity,
  CurrentProjectAccess,
  IdentityContinuations,
  IdentityError,
  IdentitySessionManager,
} from '@mosetta/identity';
import {
  MEDIA_BINDING_COLUMNS,
  SqlIdentitySessions,
  SqlMediaLibrary,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  SqlResourceOwnership,
  mediaBindingValues,
  mediaStorageFingerprint,
  resolveDocumentMediaRefs,
} from '@mosetta/tenancy';
import { describe, expect, it } from 'vitest';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { MediaApproval } from '../src/mediaApproval';
import {
  HostMediaBridge,
  MEDIA_BRIDGE_PATH,
  MediaAccessWorkflow,
  MediaConfigError,
  MediaIntegrityError,
  MediaPreviewGrants,
  MediaPublicationGuard,
  MediaResourceGate,
  PortableMediaRuntime,
  hostMediaPath,
} from '../src/media';
import type { IMediaStorageBackend, IMediaStorageBinding, IMediaStoredBytes } from '../src/media';

interface IInMemoryMediaStore {
  readonly staged: Map<string, { readonly bytes: Uint8Array; readonly type: string; readonly version: string }>;
  readonly saved: Map<string, { readonly bytes: Uint8Array; readonly type: string; readonly version: string }>;
  readonly published: Map<string, { readonly bytes: Uint8Array; readonly type: string; readonly version: string }>;
  readonly backend: IMediaStorageBackend;
  setPreviewDoc(doc: unknown): void;
}

function createInMemoryMediaBackend(): IInMemoryMediaStore {
  const staged = new Map<string, { readonly bytes: Uint8Array; readonly type: string; readonly version: string }>();
  const saved = new Map<string, { readonly bytes: Uint8Array; readonly type: string; readonly version: string }>();
  const published = new Map<string, { readonly bytes: Uint8Array; readonly type: string; readonly version: string }>();
  let previewDoc: unknown = {};
  let versionSeq = 0;

  const describeBytes = (entry: { readonly bytes: Uint8Array; readonly type: string; readonly version: string }): IMediaStoredBytes => ({
    version: entry.version,
    sha256: createHash('sha256').update(entry.bytes).digest('hex'),
    size: entry.bytes.byteLength,
    type: entry.type,
  });

  const backend: IMediaStorageBackend = {
    open: (source, _providers, storedBinding) => {
      const storage: IMediaStorageBinding = {
        discardExpired: async () => {},
        bindingId: storedBinding.bindingId,
        physicalFingerprint: storedBinding.physicalFingerprint,
        projectId: source.project.id,
        sourceKey: source.sourceKey!,
        sourceGeneration: source.sourceGeneration,
        issue: (ticket, checkpoint) => {
          checkpoint();
          return Promise.resolve({
            method: 'PUT',
            url: `https://memory.invalid/upload/${ticket.stagingKey}`,
            headers: { 'content-type': ticket.type, 'if-none-match': '*', 'cache-control': 'private, no-store' },
          });
        },
        inspectStage: async (ticket, checkpoint) => {
          await checkpoint();
          const entry = staged.get(ticket.stagingKey);
          if (!entry) throw new MediaIntegrityError('Staged object missing');
          return describeBytes(entry);
        },
        save: async (plan, checkpoint) => {
          await checkpoint();
          const entry = staged.get(plan.ticket.stagingKey);
          if (!entry) throw new MediaIntegrityError('Staged object missing during save');
          const next = { bytes: entry.bytes, type: entry.type, version: `saved-v${++versionSeq}` };
          saved.set(plan.savedKey, next);
          return describeBytes(next);
        },
        inspectSaved: async (asset, checkpoint) => {
          await checkpoint();
          const entry = saved.get(asset.savedKey);
          if (!entry) throw new MediaIntegrityError('Saved object missing');
          return describeBytes(entry);
        },
        publish: async (plan, checkpoint) => {
          await checkpoint();
          await plan.beforePublicWrite?.();
          const entry = saved.get(plan.asset.savedKey);
          if (!entry) throw new MediaIntegrityError('Saved object missing during publish');
          const next = { bytes: entry.bytes, type: entry.type, version: `pub-v${++versionSeq}` };
          published.set(plan.asset.finalKey, next);
          return describeBytes(next);
        },
        read: async (asset, options, lease) => {
          await lease.confirm();
          lease.checkpoint();
          const entry = saved.get(asset.savedKey);
          if (!entry) return new Response(null, { status: 404 });
          return new Response(options.head ? null : entry.bytes, {
            status: 200,
            headers: { 'content-type': entry.type, 'content-length': String(entry.bytes.byteLength) },
          });
        },
        publicUrl: (key) => `https://cdn.invalid/p/${key}`,
      };
      return Promise.resolve({ storage, readPreview: () => Promise.resolve(previewDoc) });
    },
    available: () => Promise.resolve(true),
  };

  return {
    staged,
    saved,
    published,
    backend,
    setPreviewDoc: (doc) => {
      previewDoc = doc;
    },
  };
}

async function setupPortableFixture() {
  const raw = migrated();
  const db = d1Like(raw);
  const registry = new SqlRegistry(db);
  const owner = await registry.signIn({ issuer: 'https://oidc.example', subject: 'sub-media', login: 'media-owner' });
  await registry.setProjectLimit(owner, 5);
  const created = await registry.create({ subdomain: 'gallery', owner });
  if (!created.ok) throw new Error('expected project');
  const projectId = created.project.id;
  await registry.setStatus(projectId, 'active');
  raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(projectId);

  const catalogues = new SqlProjectResourceCatalogues(db);
  const sourceKey = 'a'.repeat(64);
  const initial = await catalogues.source(projectId);
  await catalogues.bindSource(projectId, initial.sourceGeneration, sourceKey);
  const boundSource = await catalogues.source(projectId);

  const physical = {
    projectId,
    profileId: 'portable-memory',
    endpoint: 'https://memory.invalid/',
    privateBucket: 'priv',
    privatePrefix: 'p/',
    publicBucket: 'pub',
    publicPrefix: 'p/',
    publicBase: 'https://cdn.invalid/p/',
  };
  const binding = { ...physical, bindingId: crypto.randomUUID(), physicalFingerprint: await mediaStorageFingerprint(physical) };
  raw.prepare(`INSERT INTO project_media_storage_bindings(${MEDIA_BINDING_COLUMNS},created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,0)`)
    .run(...mediaBindingValues(binding));

  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const exported = await crypto.subtle.exportKey('jwk', generated.privateKey);
  const privateKey = { ...exported, alg: 'ES256', kid: 'media-k1' };
  const keys = new AccessKeyRepository({ keys: [privateKey] }, 'media-k1');
  const policy = new AccessPassPolicy({ issuer: 'https://auth.example', audience: 'mosetta:media' });
  const sessions = new SqlIdentitySessions(db);
  const manager = new IdentitySessionManager(policy, keys, sessions);
  const tokens = await manager.open({ personId: owner.id, kind: 'session', label: 'Browser' });
  const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()));

  const memory = createInMemoryMediaBackend();
  const providers = () => [
    { name: 'pub', source: 'host', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://cdn.invalid/' } },
  ];
  const permissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })), Date.now, 0);

  return {
    raw,
    db,
    projectId,
    sourceKey,
    sourceGeneration: boundSource.sourceGeneration,
    tokens,
    verifier,
    memory,
    providers,
    permissions,
    registry,
    owner,
    manager,
    catalogues,
    sessions,
  };
}

describe('@mosetta/media portable package (zero Cloudflare / zero R2)', () => {
  it('pins approval to the saved revision, releases only private files and retries partial copies', async () => {
    const f = await setupPortableFixture();
    let fail = true;
    const controller = new PortableMediaRuntime({
      database: f.db, permissions: f.permissions, providers: f.providers, previewKey: 'key',
      verifier: () => ({ ttlMs: 0, verifier: f.verifier }),
      backend: {
        open: async (...args) => {
          const opened = await f.memory.backend.open(...args);
          const publish = opened.storage.publish.bind(opened.storage);
          return { ...opened, storage: { ...opened.storage, publish: async (plan, checkpoint) => {
            if (fail && plan.asset.finalKey.includes('snow')) throw new MediaIntegrityError('Copy interrupted');
            return publish(plan, checkpoint);
          } } };
        },
      },
    }).createController(f.projectId);
    const post = async (path: string, input: unknown, status = 200) => {
      const response = await controller.fetch(new Request('https://site.invalid/__mosetta__/media/' + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + f.tokens.accessToken }, body: JSON.stringify(input),
      }));
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(status);
      return body;
    };
    const upload = async (name: string) => {
      const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, name.length]);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const issued = await post('upload', { scopeId: 'common', name, type: 'image/png', size: bytes.length, sha256 }) as IMediaUploadTicket;
      const key = issued.upload.url.slice('https://memory.invalid/upload/'.length);
      f.memory.staged.set(key, { bytes, type: 'image/png', version: 'v1' });
      return await post('complete', { ticket: issued.ticket }) as IMediaSaved;
    };
    const hero = await upload('hero.png');
    const lake = await upload('Lake-View.png');
    await post('publish', { resourceId: hero.resourceId, incarnation: hero.incarnation });
    const target = { resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), accessVersion: 1 };
    const input = { target, kind: 'pages', name: 'home', draftId: 'first' };
    const page = async (name: string, ref: typeof target) => {
      await new SqlResourceOwnership(f.db).seed([{
        ...ref, kind: 'pages', scopeId: 'common', projectId: f.projectId, lookupKey: 'pages/' + name,
      }]);
      f.raw.prepare('INSERT INTO project_content_entities(project_id,resource_id,kind,name) VALUES (?,?,\'pages\',?)')
        .run(f.projectId, ref.resourceId, name);
      f.raw.prepare('INSERT INTO project_content_drafts(project_id,resource_id,draft_id,seq,blob_key,blob_sha256,updated_at_ms) VALUES (?,?,\'first\',1,\'blob\',\'hash\',0)')
        .run(f.projectId, ref.resourceId);
    };
    await page('home', target);
    await page('travel', { ...target, incarnation: crypto.randomUUID(), resourceId: crypto.randomUUID() });
    const index = new SqlMediaLibrary(f.db);
    await index.index(f.projectId, [{ blobKey: 'blob', refs: mediaReferences([hero.reference, lake.reference, lake.reference]) }]);
    expect(await post('approval', input)).toMatchObject({ revision: '1', files: [{ reference: lake.reference, title: 'Lake View' }] });
    const remove = { action: 'delete', resourceId: lake.resourceId, incarnation: lake.incarnation };
    expect(await post('library', remove, 409)).toMatchObject({ error: { code: 'MEDIA_IN_USE' }, usages: expect.arrayContaining([
      expect.objectContaining({ key: 'home', draft: true }), expect.objectContaining({ key: 'travel', draft: true }),
    ]) });
    const snow = await upload('snow.png');
    await index.index(f.projectId, [{ blobKey: 'next', refs: mediaReferences([hero.reference, lake.reference, snow.reference]) }]);
    f.raw.prepare('UPDATE project_content_drafts SET seq=2,blob_key=\'next\' WHERE resource_id=?').run(target.resourceId);
    const approve = (revision: string, ...references: string[]) => post('approval', { ...input, approval: { revision, references } });
    expect(await approve('1', lake.reference)).toMatchObject({ error: 'changed', revision: '2' });
    expect(await approve('2', lake.reference)).toMatchObject({ error: 'changed' });
    expect(f.memory.published.size).toBe(1);
    expect(await approve('2', lake.reference, snow.reference)).toMatchObject({
      error: 'failed', files: [{ reference: snow.reference }], statuses: expect.arrayContaining([
        expect.objectContaining({ reference: lake.reference, published: true }),
        expect.objectContaining({ reference: snow.reference, published: false }),
      ]),
    });
    fail = false;
    expect(await approve('2', snow.reference)).toMatchObject({ files: [], statuses: [{ reference: snow.reference, published: true }] });
    expect(await post('approval', input)).toEqual({ revision: '2', files: [] });
    expect(f.memory.published.size).toBe(3);
    await new MediaPublicationGuard(f.db).assertPublished(f.projectId, [hero.reference, lake.reference, snow.reference]);
  });

  it('runs the full issue -> complete -> private read -> preview share -> publish -> guard lifecycle over plain in-memory storage', async () => {
    const f = await setupPortableFixture();

    expect(await PortableMediaRuntime.isAvailable(f.projectId, { database: f.db, backend: f.memory.backend, providers: f.providers })).toBe(true);
    expect(await PortableMediaRuntime.isAvailable('missing-project', { database: f.db, backend: f.memory.backend, providers: f.providers })).toBe(false);
    expect(hostMediaPath('/__mosetta__/media/upload')).toBe(true);
    expect(hostMediaPath('/__mosetta__/other')).toBe(false);

    const controller = new PortableMediaRuntime({
      database: f.db,
      backend: f.memory.backend,
      permissions: f.permissions,
      providers: f.providers,
      previewKey: 'portable-preview-key',
      verifier: () => ({ ttlMs: 0, verifier: f.verifier }),
    }).createController(f.projectId);

    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    // 1. Issue upload ticket
    const uploadRes = await controller.fetch(new Request(`https://site.invalid${MEDIA_UPLOAD_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scopeId: 'common', name: 'logo.png', type: 'image/png', size: bytes.length, sha256 }),
    }));
    expect(uploadRes.status).toBe(200);
    const issued = await uploadRes.json() as IMediaUploadTicket;
    expect(issued.ticket).toMatch(/^[a-f0-9]{64}$/);
    expect(issued.upload.url).toContain('https://memory.invalid/upload/');
    const stagingKey = issued.upload.url.slice('https://memory.invalid/upload/'.length);

    // Reject bad upload input
    const badUploadRes = await controller.fetch(new Request(`https://site.invalid${MEDIA_UPLOAD_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scopeId: 'common', name: 'logo.png', type: 'image/png', size: bytes.length, sha256, extra: true }),
    }));
    expect(badUploadRes.status).toBe(400);

    // 2. Stage bytes & complete upload (including idempotent retry)
    f.memory.staged.set(stagingKey, { bytes, type: 'image/png', version: 'stage-v1' });
    const completeRes = await controller.fetch(new Request(`https://site.invalid${MEDIA_COMPLETE_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: issued.ticket }),
    }));
    expect(completeRes.status).toBe(200);
    const saved = await completeRes.json() as IMediaSaved;
    expect(saved.size).toBe(bytes.length);

    const retryCompleteRes = await controller.fetch(new Request(`https://site.invalid${MEDIA_COMPLETE_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: issued.ticket }),
    }));
    expect(retryCompleteRes.status).toBe(200);
    expect(await retryCompleteRes.json()).toEqual(saved);

    // 3. Private asset fails MediaPublicationGuard before publish and requires auth or grant to read
    const guard = new MediaPublicationGuard(f.db);
    await expect(guard.assertPublished(f.projectId, { hero: saved.reference })).rejects.toBeInstanceOf(IdentityError);
    await expect(guard.assertPublished(f.projectId, { id: 'root', children: [] })).resolves.toBeUndefined();

    const unauthRead = await controller.fetch(new Request(`https://site.invalid${saved.reference}`));
    expect(unauthRead.status).toBe(401);

    const authedRead = await controller.fetch(new Request(`https://site.invalid${saved.reference}`, {
      headers: { authorization: `Bearer ${f.tokens.accessToken}` },
    }));
    expect(authedRead.status).toBe(200);
    expect(new Uint8Array(await authedRead.arrayBuffer())).toEqual(bytes);

    // 4. Share preview lease and read via mediaGrant without bearer token
    await new SqlResourceOwnership(f.db).seed([{
      projectId: f.projectId,
      resourceId: crypto.randomUUID(),
      incarnation: crypto.randomUUID(),
      accessVersion: 1,
      scopeId: 'common',
      kind: 'pages',
      lookupKey: 'pages/home',
    }]);
    f.memory.setPreviewDoc({ hero: saved.reference });
    const shareRes = await controller.fetch(new Request(`https://site.invalid${MEDIA_SHARE_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ previewToken: 'home.d-000001', expiresAtMs: Date.now() + 60_000 }),
    }));
    expect(shareRes.status).toBe(200);
    const { grant } = await shareRes.json() as { grant: string };
    expect(grant).toBeTruthy();

    const grantRead = await controller.fetch(new Request(`https://site.invalid${saved.reference}?mediaGrant=${encodeURIComponent(grant)}`));
    expect(grantRead.status).toBe(200);
    expect(new Uint8Array(await grantRead.arrayBuffer())).toEqual(bytes);

    // 5. Publish asset -> passes MediaPublicationGuard and redirects unauthenticated reads with 302
    const publishRes = await controller.fetch(new Request(`https://site.invalid${MEDIA_PUBLISH_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ resourceId: saved.resourceId, incarnation: saved.incarnation }),
    }));
    expect(publishRes.status).toBe(200);
    const published = await publishRes.json() as IMediaPublished;
    expect(published.url).toContain('https://cdn.invalid/p/media/');

    const idempotentPublish = await controller.fetch(new Request(`https://site.invalid${MEDIA_PUBLISH_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ resourceId: saved.resourceId, incarnation: saved.incarnation }),
    }));
    expect(await idempotentPublish.json()).toEqual(published);

    await expect(guard.assertPublished(f.projectId, { hero: saved.reference })).resolves.toBeUndefined();

    const publicRedirect = await controller.fetch(new Request(`https://site.invalid${saved.reference}`));
    expect(publicRedirect.status).toBe(302);
    expect(publicRedirect.headers.get('location')).toBe(published.url);

    // 6. HostMediaBridge.available works over plain HTTP fetcher
    const available = await HostMediaBridge.available(f.projectId, 'https://site.invalid', {
      fetch: (request) => Promise.resolve(new Response(null, {
        status: new URL(request.url).pathname === `${MEDIA_BRIDGE_PATH}${f.projectId}/__mosetta__/media/availability` ? 204 : 404,
      })),
    });
    expect(available).toBe(true);
  });

  it('validates MediaPreviewGrants options and legacy constructors and rejects invalid lease inputs or tokens', async () => {
    const f = await setupPortableFixture();
    const viaOptions = new MediaPreviewGrants({
      database: f.db,
      projectId: f.projectId,
      secret: 'secret-key',
      source: { sourceKey: f.sourceKey, sourceGeneration: f.sourceGeneration },
    });
    const viaLegacy = new MediaPreviewGrants(
      f.db,
      f.projectId,
      'secret-key',
      { sourceKey: f.sourceKey, sourceGeneration: f.sourceGeneration },
    );

    const fakeOwnership = {
      projectId: f.projectId,
      resourceId: crypto.randomUUID(),
      kind: 'media' as const,
      lookupKey: 'media/a.png',
      incarnation: crypto.randomUUID(),
      scopeId: 'common',
      accessVersion: 1,
      state: 'live' as const,
    };
    const fakeAsset = {
      projectId: f.projectId,
      resourceId: fakeOwnership.resourceId,
      incarnation: fakeOwnership.incarnation,
      savedVersion: 'v1',
      sha256: 'b'.repeat(64),
    } as Parameters<MediaPreviewGrants['read']>[1];

    expect(await viaOptions.read('not-a-valid-token', fakeAsset, fakeOwnership)).toBeNull();
    expect(await viaLegacy.read('x'.repeat(3000), fakeAsset, fakeOwnership)).toBeNull();

    await expect(
      viaOptions.issueDirect(
        {} as Parameters<MediaPreviewGrants['issueDirect']>[0],
        { pageOwnership: fakeOwnership, previewToken: 'home.d-000001', expiresAtMs: Date.now() - 1000, assets: [] },
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(MediaConfigError);
  });

  it('PM-0147: rejects forged/unauthorized tokens in MediaAccessWorkflow.share() with zero media presence oracle', async () => {
    const f = await setupPortableFixture();
    await new SqlResourceOwnership(f.db).seed([{
      projectId: f.projectId,
      resourceId: crypto.randomUUID(),
      incarnation: crypto.randomUUID(),
      accessVersion: 1,
      scopeId: 'common',
      kind: 'pages',
      lookupKey: 'pages/home',
    }]);

    const controller = new PortableMediaRuntime({
      database: f.db,
      backend: f.memory.backend,
      permissions: f.permissions,
      providers: f.providers,
      previewKey: 'portable-preview-key',
      verifier: () => ({ ttlMs: 0, verifier: f.verifier }),
    }).createController(f.projectId);

    const sharePayload = JSON.stringify({ previewToken: 'home.d-000001', expiresAtMs: Date.now() + 60_000 });
    const missingPayload = JSON.stringify({ previewToken: 'missing.d-000001', expiresAtMs: Date.now() + 60_000 });

    // 1) With 0 media in project: forged token MUST get 401 (never 200 { grant: null }), identically for existing and missing pages
    const forgedExisting0 = await controller.fetch(new Request(`https://site.invalid${MEDIA_SHARE_PATH}`, {
      method: 'POST',
      headers: { authorization: 'Bearer forged.invalid.token', 'content-type': 'application/json' },
      body: sharePayload,
    }));
    expect(forgedExisting0.status).toBe(401);

    const forgedMissing0 = await controller.fetch(new Request(`https://site.invalid${MEDIA_SHARE_PATH}`, {
      method: 'POST',
      headers: { authorization: 'Bearer forged.invalid.token', 'content-type': 'application/json' },
      body: missingPayload,
    }));
    expect(forgedMissing0.status).toBe(401);

    // 2) Direct MediaAccessWorkflow without reads still rejects forged authority on 0 media (before EXISTS query)
    const boundSource = await f.catalogues.source(f.projectId);
    const currentId = new CurrentIdentity(f.sessions, f.sessions);
    const current = new CurrentProjectAccess(
      f.sessions,
      f.sessions,
      new MaterializedProjectAuthorization(f.catalogues, f.registry, f.sourceKey, f.providers, f.permissions),
      Date.now,
      0,
    );
    const forgedAuth = new FixedCredentialResourceAuthority(
      'forged.invalid.token',
      f.verifier,
      current,
      ({ ownership }) => ({ permission: 'content.read', scopeId: ownership.scopeId! }),
    ).authority;
    const opened = await f.memory.backend.open(boundSource, [], {
      projectId: f.projectId, bindingId: 'b1', profileId: 'p1', endpoint: 'https://memory.invalid/',
      privateBucket: 'priv', privatePrefix: 'p/', publicBucket: 'pub', publicPrefix: 'p/',
      publicBase: 'https://cdn.invalid/p/', physicalFingerprint: 'fp',
    });
    let previewReads = 0;
    const directWorkflow = new MediaAccessWorkflow({
      gate: new MediaResourceGate({
        database: f.db,
        projectId: f.projectId,
        authority: forgedAuth,
        continuations: new IdentityContinuations(currentId, current),
        storage: opened.storage,
      }),
      preview: {
        grants: new MediaPreviewGrants({
          database: f.db,
          projectId: f.projectId,
          secret: 'portable-preview-key',
          source: { sourceKey: f.sourceKey, sourceGeneration: f.sourceGeneration },
        }),
        read: () => {
          previewReads += 1;
          return Promise.resolve({});
        },
      },
    });
    await expect(directWorkflow.share({ previewToken: 'home.d-000001', expiresAtMs: Date.now() + 60_000 })).rejects.toMatchObject({ status: 401 });
    expect(previewReads).toBe(0);

    // 3) Valid owner token on 0 media returns 200 { grant: null } without reading preview document
    const validZero = await controller.fetch(new Request(`https://site.invalid${MEDIA_SHARE_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
      body: sharePayload,
    }));
    expect(validZero.status).toBe(200);
    expect(await validZero.json()).toEqual({ grant: null });
  });

  it('PM-0147: aligns MediaPublicationGuard & MediaApproval for embedded refs, prevents cross-scope SHA-256 leaks, and propagates 403 on release', async () => {
    const f = await setupPortableFixture();
    const adminScope = await f.registry.createScope(f.projectId, { title: 'Admin' });
    const blogScope = await f.registry.createScope(f.projectId, { title: 'Blog' });
    if (!adminScope.ok || !blogScope.ok) throw new Error('scope fixture');

    const blobs = new Map<string, unknown>();
    const runtime = new PortableMediaRuntime({
      database: f.db,
      backend: f.memory.backend,
      permissions: f.permissions,
      providers: f.providers,
      previewKey: 'portable-preview-key',
      verifier: () => ({ ttlMs: 0, verifier: f.verifier }),
    });
    const controller = runtime.createController(f.projectId);

    const uploadToScope = async (scopeId: string, name: string, bytes: Uint8Array) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const issueRes = await controller.fetch(new Request(`https://site.invalid${MEDIA_UPLOAD_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ scopeId, name, type: 'image/png', size: bytes.length, sha256 }),
      }));
      expect(issueRes.status).toBe(200);
      const issued = await issueRes.json() as IMediaUploadTicket;
      const key = issued.upload.url.slice('https://memory.invalid/upload/'.length);
      f.memory.staged.set(key, { bytes, type: 'image/png', version: 'v1' });
      const doneRes = await controller.fetch(new Request(`https://site.invalid${MEDIA_COMPLETE_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${f.tokens.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: issued.ticket }),
      }));
      expect(doneRes.status).toBe(200);
      return { saved: await doneRes.json() as IMediaSaved, sha256 };
    };

    // Upload private media in Admin scope and Blog scope
    const secretBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 99, 100]);
    const { saved: adminSecret, sha256: secretSha } = await uploadToScope(adminScope.scope.id, 'secret.png', secretBytes);
    const blogBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]);
    const { saved: blogPhoto } = await uploadToScope(blogScope.scope.id, 'blog.png', blogBytes);

    // 1) MediaPublicationGuard blocks embedded Markdown, HTML, and ?variant=thumb refs to unpublished private media
    const guard = new MediaPublicationGuard(f.db);
    await expect(guard.assertPublished(f.projectId, { md: `![pic](${blogPhoto.reference})` })).rejects.toBeInstanceOf(IdentityError);
    await expect(guard.assertPublished(f.projectId, { html: `<img src="${blogPhoto.reference}" />` })).rejects.toBeInstanceOf(IdentityError);
    await expect(guard.assertPublished(f.projectId, { thumb: `${blogPhoto.reference}?variant=thumb` })).rejects.toBeInstanceOf(IdentityError);

    // 2) Cross-scope SHA-256 collision: Blog draft references palette asset site-assets/<secretSha>
    // Even after resolveDocumentMediaRefs indexes adminSecret into media_blob_refs, MediaApproval reads the draft blob
    // via mediaReferences(document) so it neither blocks Blog editor with 403 nor exposes Admin's private file!
    const blogPageTarget = { resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), accessVersion: 1 };
    await new SqlResourceOwnership(f.db).seed([{
      ...blogPageTarget, projectId: f.projectId, kind: 'pages', scopeId: blogScope.scope.id, lookupKey: 'pages/post',
    }]);
    f.raw.prepare('INSERT INTO project_content_entities(project_id,resource_id,kind,name) VALUES (?,?,\'pages\',\'post\')')
      .run(f.projectId, blogPageTarget.resourceId);
    const paletteDoc = { id: 'root', children: [{ id: 'bg', settings: { src: `site-assets/${secretSha}` } }] };
    blobs.set('blobs/palette-doc.json', paletteDoc);
    f.raw.prepare('INSERT INTO project_content_drafts(project_id,resource_id,draft_id,seq,blob_key,blob_sha256,updated_at_ms) VALUES (?,?,\'d1\',1,\'blobs/palette-doc.json\',\'h1\',0)')
      .run(f.projectId, blogPageTarget.resourceId);
    const mediaSql = new SqlMediaLibrary(f.db);
    await mediaSql.index(f.projectId, [{
      blobKey: 'blobs/palette-doc.json',
      refs: await resolveDocumentMediaRefs(mediaSql, f.projectId, paletteDoc),
    }]);

    // Build MediaApproval backed by blobs map and verify both Blog-scoped reader and Owner see 0 pending private media
    const boundSource = await f.catalogues.source(f.projectId);
    const currentId = new CurrentIdentity(f.sessions, f.sessions);
    const current = new CurrentProjectAccess(
      f.sessions,
      f.sessions,
      new MaterializedProjectAuthorization(f.catalogues, f.registry, f.sourceKey, f.providers, f.permissions),
      Date.now,
      0,
    );
    const opened = await f.memory.backend.open(boundSource, [], {
      projectId: f.projectId, bindingId: 'b2', profileId: 'p1', endpoint: 'https://memory.invalid/',
      privateBucket: 'priv', privatePrefix: 'p/', publicBucket: 'pub', publicPrefix: 'p/',
      publicBase: 'https://cdn.invalid/p/', physicalFingerprint: 'fp',
    });
    const makeApproval = async (token: string) => {
      const { FixedCredentialStoreReadAuthority } = await import('@mosetta/host-platform/authorities');
      const { SqlResourceReadGuard } = await import('@mosetta/tenancy');
      const readGuard = new SqlResourceReadGuard(f.db);
      const auth = new FixedCredentialResourceAuthority(token, f.verifier, current).authority;
      const gate = new MediaResourceGate({
        database: f.db,
        projectId: f.projectId,
        authority: auth,
        continuations: new IdentityContinuations(currentId, current),
        storage: opened.storage,
      });
      return new MediaApproval(
        gate,
        () => FixedCredentialStoreReadAuthority.bind(f.projectId, token, f.verifier, current, {
          lookup: readGuard.lookup.bind(readGuard),
          list: readGuard.list.bind(readGuard),
          confirm: readGuard.confirm.bind(readGuard),
          confirmBatch: readGuard.confirmMediaBatch.bind(readGuard),
        }, currentId),
        (key) => Promise.resolve(blobs.get(key) ?? null),
      );
    };

    const blogReadOnlyToken = await f.manager.open({
      personId: f.owner.id,
      kind: 'program',
      label: 'BlogReaderOnly',
      grant: {
        id: crypto.randomUUID(),
        ceiling: [{ projectId: f.projectId, permission: 'content.read', scopeId: blogScope.scope.id }],
      },
    });
    const blogApproval = await makeApproval(blogReadOnlyToken.accessToken);
    expect(await blogApproval.run({ target: blogPageTarget, kind: 'pages', name: 'post', draftId: 'd1' }))
      .toEqual({ revision: '1', files: [] });
    const ownerApproval = await makeApproval(f.tokens.accessToken);
    expect(await ownerApproval.run({ target: blogPageTarget, kind: 'pages', name: 'post', draftId: 'd1' }))
      .toEqual({ revision: '1', files: [] });

    // 3) Embedded Markdown + ?variant=thumb media in draft IS detected by MediaApproval,
    // and caller with only content.read (no content.publish) gets 403 FORBIDDEN (NOT 200 { error: 'failed' })!
    const embeddedDoc = { id: 'root', children: [{ id: 'm', settings: { md: `![blog](${blogPhoto.reference}?variant=thumb)` } }] };
    blobs.set('blobs/embedded-doc.json', embeddedDoc);
    f.raw.prepare('UPDATE project_content_drafts SET seq=2, blob_key=\'blobs/embedded-doc.json\' WHERE project_id=? AND resource_id=? AND draft_id=\'d1\'')
      .run(f.projectId, blogPageTarget.resourceId);

    const pending = await blogApproval.run({ target: blogPageTarget, kind: 'pages', name: 'post', draftId: 'd1' });
    expect(pending).toMatchObject({ revision: '2', files: [{ reference: blogPhoto.reference }] });

    await expect(
      blogApproval.run({
        target: blogPageTarget,
        kind: 'pages',
        name: 'post',
        draftId: 'd1',
        approval: { revision: '2', references: [blogPhoto.reference] },
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner with publish rights approves & publishes -> MediaPublicationGuard now passes for Markdown/HTML/thumb!
    const approved = await ownerApproval.run({
      target: blogPageTarget,
      kind: 'pages',
      name: 'post',
      draftId: 'd1',
      approval: { revision: '2', references: [blogPhoto.reference] },
    });
    expect(approved).toMatchObject({ files: [], statuses: [{ reference: blogPhoto.reference, published: true }] });
    await expect(guard.assertPublished(f.projectId, embeddedDoc)).resolves.toBeUndefined();
    // Admin's private file was never published
    await expect(guard.assertPublished(f.projectId, { secret: adminSecret.reference })).rejects.toBeInstanceOf(IdentityError);
  });
});
