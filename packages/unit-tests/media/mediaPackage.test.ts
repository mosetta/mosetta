import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  AccessPassVerifier,
  IdentitySessionManager,
} from '../../identity/src/identity';
import {
  MEDIA_BINDING_COLUMNS,
  SqlIdentitySessions,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  mediaBindingValues,
  mediaStorageFingerprint,
} from '../../tenancy/src/tenancy';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import {
  MEDIA_BRIDGE_PATH,
  assertPublishedMedia,
  hostMediaAvailable,
  hostMediaPath,
  portableRootMediaAvailable,
  portableRootMediaController,
} from '../../media/src/media';
import type { IMediaStorageBackend, IMediaStorageBinding } from '../../media/src/media';
import { d1Like, migrated } from '../tenancy/sqlite';

describe('@mosetta/media portable package (zero Cloudflare / zero R2)', () => {
  it('runs portableRootMediaAvailable, portableRootMediaController, and hostMediaAvailable over a plain in-memory storage backend', async () => {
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
    await catalogues.bindSource(projectId, (await catalogues.source(projectId)).sourceGeneration, sourceKey);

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

    const privateKey = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'media-k1' };
    const keys = new AccessKeyRepository({ keys: [privateKey] }, 'media-k1');
    const policy = new AccessPassPolicy({ issuer: 'https://auth.example', audience: 'mosetta:media' });
    const sessions = new SqlIdentitySessions(db);
    const manager = new IdentitySessionManager(policy, keys, sessions);
    const tokens = await manager.open({ personId: owner.id, kind: 'session', label: 'Browser' });
    const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()));

    const backend: IMediaStorageBackend = {
      open: (source, _providers, storedBinding) => {
        const storage: IMediaStorageBinding = {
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
          inspectStage: () => Promise.reject(new Error('not used')),
          inspectSaved: () => Promise.reject(new Error('not used')),
          save: () => Promise.reject(new Error('not used')),
          publish: () => Promise.reject(new Error('not used')),
          read: () => Promise.resolve(new Response(null, { status: 404 })),
          publicUrl: (key) => `https://cdn.invalid/p/${key}`,
        };
        return Promise.resolve({ storage, readPreview: () => Promise.resolve({}) });
      },
      available: () => Promise.resolve(true),
    };

    const providers = () => [{ name: 'pub', source: 'host', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://cdn.invalid/' } }];
    const permissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json([])), Date.now, 0);

    expect(await portableRootMediaAvailable(projectId, { database: db, backend, providers })).toBe(true);
    expect(hostMediaPath('/__mosetta__/media/upload')).toBe(true);
    expect(hostMediaPath('/__mosetta__/other')).toBe(false);

    const controller = portableRootMediaController(projectId, {
      database: db,
      backend,
      permissions,
      providers,
      previewKey: 'portable-preview-key',
      verifier: () => ({ ttlMs: 0, verifier }),
    });

    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const uploadRes = await controller.fetch(new Request('https://site.invalid/__mosetta__/media/upload', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scopeId: 'common', name: 'logo.png', type: 'image/png', size: bytes.length, sha256 }),
    }));
    expect(uploadRes.status).toBe(200);
    const issued = await uploadRes.json() as { ticket: string; upload: { url: string } };
    expect(issued.ticket).toBeTruthy();
    expect(issued.upload.url).toContain('https://memory.invalid/upload/');

    // hostMediaAvailable works over plain HTTP fetcher
    const available = await hostMediaAvailable(projectId, 'https://site.invalid', {
      fetch: (request) => Promise.resolve(new Response(null, {
        status: new URL(request.url).pathname === `${MEDIA_BRIDGE_PATH}${projectId}/__mosetta__/media/availability` ? 204 : 404,
      })),
    });
    expect(available).toBe(true);

    // assertPublishedMedia accepts documents with no private media references
    await expect(assertPublishedMedia(db, projectId, { id: 'root', children: [] })).resolves.toBeUndefined();
  });
});
