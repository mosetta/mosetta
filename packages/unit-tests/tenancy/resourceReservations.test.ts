import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { IdentityError, ProjectCataloguePolicy } from '../../identity/src/identity';
import type { IAccessProof, IIdentityContinuation } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { SqlMediaUploads } from '../../tenancy/src/resources/sqlMediaUploads';
import type { IMediaTicketRecord } from '../../tenancy/src/resources/sqlMediaUploads';
import { SqlMediaResources } from '../../tenancy/src/resources/sqlMediaResources';
import { MEDIA_BINDING_COLUMNS, mediaBindingValues, mediaStorageFingerprint } from '../../tenancy/src/resources/sqlMediaStorageBindings';
import { PROJECT_MEMORY_KINDS, SqlProjectMemoryPrimary } from '../../tenancy/src/resources/sqlProjectMemory';
import type { IProjectMemorySqlCheck } from '../../tenancy/src/resources/sqlProjectMemory';
import type { IResourceAuthorityCheck, IResourceSeed } from '../../tenancy/src/resources/model';
import { d1Like } from './sqlite';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
    } finally {
      db.close();
    }
  }
});

const seed = (resourceId = 'r1', scopeId = 'common', lookupKey = 'pages/article'): IResourceSeed => ({
  projectId: 'project',
  resourceId,
  kind: 'pages',
  lookupKey,
  incarnation: 'incarnation-' + resourceId,
  scopeId,
  accessVersion: 1,
});

async function fixture() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const step of REGISTRY_MIGRATIONS) db.exec(step.sql);

  const seconds = Math.floor(Date.now() / 1e3);
  db.exec(`
    INSERT INTO users (id, via, login, created_at) VALUES ('alice', 'test', 'display', '2026-01-01');
    INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at)
    VALUES ('project', 'project', 'active', 'shared', 'proj/', '2026-01-01'),
           ('foreign', 'foreign', 'active', 'shared', 'foreign/', '2026-01-01');
    INSERT INTO project_access_versions (project_id, revision) VALUES ('project', 1), ('foreign', 1);
    INSERT INTO project_scopes (project_id, id, title, title_key, created_at)
    VALUES ('project', 'common', 'Common', 'common', '2026-01-01'),
           ('project', 'blog', 'Blog', 'blog', '2026-01-01'),
           ('foreign', 'elsewhere', 'Elsewhere', 'elsewhere', '2026-01-01');
  `);
  db.prepare('INSERT INTO identity_sessions (id, person_id, kind, label, created_at, expires_at) VALUES (\'session\', \'alice\', \'session\', \'Browser\', ?, ?)')
    .run(seconds - 10, seconds + 600);

  const sql = d1Like(db);
  const catalogueStore = new SqlProjectResourceCatalogues(sql);
  const sourceKey = 'c'.repeat(64);
  await catalogueStore.bindSource('project', (await catalogueStore.source('project')).sourceGeneration, sourceKey);
  const materialized = await catalogueStore.materialize(
    await catalogueStore.source('project'),
    sourceKey,
    [{ name: 'content.edit', target: 'resource' }, { name: 'content.publish', target: 'resource' }],
    Date.now(),
    Date.now() + 60_000,
  );

  // Bind physical media storage for 'project'.
  const bindingSpec = {
    projectId: 'project',
    bindingId: 'bind-project-1',
    profileId: 'managed-default',
    endpoint: 'https://r2.invalid',
    privateBucket: 'private-bucket',
    privatePrefix: 'proj/',
    publicBucket: 'public-bucket',
    publicPrefix: 'pub/',
    publicBase: 'https://cdn.invalid',
  };
  const fingerprint = await mediaStorageFingerprint(bindingSpec);
  await sql.prepare(`INSERT INTO project_media_storage_bindings (${MEDIA_BINDING_COLUMNS}, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(...mediaBindingValues({ ...bindingSpec, physicalFingerprint: fingerprint }), Date.now()).run();

  const proof: IAccessProof = {
    issuer: 'https://identity.invalid',
    audience: 'mosetta:fixture',
    personId: 'alice',
    sessionId: 'session',
    tokenId: 'original-token-id',
    kind: 'session',
    issuedAt: seconds - 1,
    expiresAt: seconds + 100,
    via: [],
  };

  const continuation: IIdentityContinuation = {
    projectId: 'project',
    proof,
    session: {
      id: 'session',
      personId: 'person',
      kind: 'session',
      createdAt: seconds - 10,
      expiresAt: seconds + 600,
    },
    grants: [],
    witness: {
      issuer: proof.issuer,
      audience: proof.audience,
      personId: proof.personId,
      sessionId: proof.sessionId,
      rootKind: 'session',
      rootGrantId: null,
      ancestorTokenId: proof.tokenId,
    },
    floor: [{ projectId: 'project', permission: 'content.edit', scopeId: 'common' }],
    expiresAtMs: (seconds + 100) * 1000,
  };

  const check = (overrides: Partial<IResourceAuthorityCheck> = {}): IResourceAuthorityCheck => {
    const now = Date.now();
    return {
      catalogue: materialized.witness,
      proof: { ...proof },
      accessRevision: Number(db.prepare('SELECT revision FROM project_access_versions WHERE project_id = \'project\'').get()!.revision),
      checkedAtMs: now,
      decisionDeadlineMs: now + 30_000,
      sourceDeadlineMs: now + 30_000,
      cacheable: true,
      ceilingDigest: 'b'.repeat(64),
      ...overrides,
    };
  };

  const memoryCheck = (overrides: Partial<IProjectMemorySqlCheck> = {}): IProjectMemorySqlCheck => ({
    ...check(),
    sourcePolicy: {
      slot: 'content',
      deploymentId: 'origin-policy-v1',
      revision: Number(db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id = \'origin-policy-v1\'').get()!.revision),
      pinId: '0000000000000000000000000000000000000000000000000000000000000001',
    },
    ...overrides,
  });

  const makeTicket = async (overrides: Partial<IMediaTicketRecord> = {}): Promise<IMediaTicketRecord> => {
    const id = overrides.resourceId ?? crypto.randomUUID();
    const incarnation = overrides.incarnation ?? crypto.randomUUID();
    const now = Date.now();
    return {
      ticketDigest: await ProjectCataloguePolicy.hash(crypto.randomUUID()),
      projectId: 'project',
      resourceId: id,
      incarnation,
      scopeId: 'common',
      accessVersion: 1,
      ownerPersonId: 'alice',
      ownerProofDigest: await ProjectCataloguePolicy.hash(JSON.stringify(proof)),
      continuation,
      sourceKey,
      sourceGeneration: materialized.witness.sourceGeneration,
      commandDigest: 'a'.repeat(64),
      sha256: 'e'.repeat(64),
      size: 2048,
      type: 'image/png',
      stagingKey: `staging/project/${id}/${incarnation}`,
      finalKey: `media/${id}/photo.png`,
      issueOperationId: crypto.randomUUID(),
      publishOperationId: crypto.randomUUID(),
      expiresAtMs: now + 60_000,
      ...overrides,
    };
  };

  return {
    db,
    sql,
    sourceKey,
    materialized,
    proof,
    continuation,
    ownership: new SqlResourceOwnership(sql),
    uploads: new SqlMediaUploads(sql),
    media: new SqlMediaResources(sql),
    memory: new SqlProjectMemoryPrimary(sql),
    check,
    memoryCheck,
    makeTicket,
  };
}

describe('migration 0044_retire_resource_locks on a populated database', () => {
  it('retires all 7 lock/execution tables and 2 legacy media staging tables while preserving live rows and FK integrity', () => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    db.exec('PRAGMA foreign_keys = ON');

    const before0044 = REGISTRY_MIGRATIONS.filter((step) => step.name < '0044_retire_resource_locks');
    const step0044 = REGISTRY_MIGRATIONS.find((step) => step.name === '0044_retire_resource_locks');
    expect(step0044).toBeDefined();
    for (const step of before0044) db.exec(step.sql);

    const seconds = Math.floor(Date.now() / 1e3);
    db.exec(`
      INSERT INTO users (id, via, login, created_at) VALUES ('alice', 'test', 'alice', '2026-01-01');
      INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at)
      VALUES ('proj', 'proj', 'active', 'shared', 'proj/', '2026-01-01');
      INSERT INTO project_access_versions (project_id, revision) VALUES ('proj', 1);
      INSERT INTO project_scopes (project_id, id, title, title_key, created_at)
      VALUES ('proj', 'common', 'Common', 'common', '2026-01-01');
      INSERT INTO project_media_storage_bindings
        (project_id, binding_id, profile_id, physical_fingerprint, endpoint, private_bucket, private_prefix, public_bucket, public_prefix, public_base, created_at_ms)
      VALUES ('proj', 'b1', 'default', '${'f'.repeat(64)}', 'https://r2.invalid', 'priv', 'proj/', 'pub', 'pub/', 'https://cdn.invalid', 1000);
      INSERT INTO identity_sessions (id, person_id, kind, label, created_at, expires_at)
      VALUES ('sess', 'alice', 'session', 'Browser', ${seconds - 10}, ${seconds + 600});
    `);

    // Populate resource_ownership (page + media + notes), mutual FK cycle via active_operation_id,
    // all 7 retired tables, content manifest tables, and media tables!
    db.exec(`
      INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state, active_operation_id)
      VALUES
        ('proj', 'page-1', 'pages', 'pages/home', 'inc-page-1', 'common', 1, 'live', NULL),
        ('proj', 'media-1', 'media', 'media/media-1/a.png', 'inc-media-1', 'common', 1, 'live', NULL),
        ('proj', 'notes-1', 'project-notes', 'notes/main', 'inc-notes-1', 'common', 1, 'live', NULL);

      INSERT INTO resource_mutations (operation_id, nonce, project_id, resource_id, incarnation, access_version, operation, intent_json, authority_json, credential_key, payload_digest, recovery_payload, staging_ref, projection, state, created_at_ms)
      VALUES
        ('op-issue', 'n-issue', 'proj', 'media-1', 'inc-media-1', 1, 'save', '{}', '{}', 'cred', 'd', 'p', NULL, 0, 'completed', 1000),
        ('op-complete', 'n-complete', 'proj', 'media-1', 'inc-media-1', 1, 'save', '{}', '{}', 'cred', 'd', 'p', NULL, 0, 'completed', 1001),
        ('op-publish', 'n-publish', 'proj', 'media-1', 'inc-media-1', 1, 'publish', '{}', '{}', 'cred', 'd', 'p', NULL, 1, 'completed', 1002),
        ('op-stuck', 'n-stuck', 'proj', 'page-1', 'inc-page-1', 1, 'save', '{}', '{}', 'cred', 'd', 'p', NULL, 1, 'reserved', 1003);

      UPDATE resource_ownership SET active_operation_id = 'op-stuck' WHERE project_id = 'proj' AND resource_id = 'page-1';

      INSERT INTO resource_execution (operation_id, claim_nonce, state, step_count, claimed_at_ms)
      VALUES ('op-stuck', 'claim-stuck', 'owned', 1, 1004);
      INSERT INTO resource_execution_steps (operation_id, step_id, step_nonce, step_order, request_digest, authority_json, state, claimed_at_ms)
      VALUES ('op-stuck', 'step-1', 'sn-1', 1, 'd', '{}', 'claimed', 1005);
      INSERT INTO resource_content_plans (operation_id, claim_nonce, command_digest, plan_digest, staging_ref, stage_request_digest, steps_json, created_at_ms)
      VALUES ('op-stuck', 'claim-stuck', 'cd', 'pd', 'sr', 'srd', '[]', 1006);
      INSERT INTO resource_projection_locks (project_id, operation_id) VALUES ('proj', 'op-stuck');
      INSERT INTO resource_lookup_locks (project_id, kind, lookup_key, operation_id) VALUES ('proj', 'pages', 'pages/other', 'op-stuck');
      INSERT INTO resource_initializations (project_id, resource_id, operation_id, state) VALUES ('proj', 'page-1', 'op-stuck', 'pending');

      INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, deleted)
      VALUES ('proj', 'page-1', 'pages', 'home', 1, 2, 0, 0);
      INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, created_at_ms)
      VALUES ('proj', 'page-1', 1, 'published', 'blobs/${'a'.repeat(64)}.json', '${'a'.repeat(64)}', '/', 1000);
      INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, updated_at_ms)
      VALUES ('proj', 'page-1', 'd1', 1, 1, 'blobs/${'b'.repeat(64)}.json', '${'b'.repeat(64)}', 1000);

      INSERT INTO media_upload_tickets
        (ticket_digest, project_id, resource_id, incarnation, scope_id, access_version, owner_person_id, owner_proof_digest,
         continuation_json, source_key, source_generation, command_digest, expected_sha256, size, content_type,
         staging_key, final_key, issue_operation_id, publish_operation_id, expires_at_ms)
      VALUES
        ('td-1', 'proj', 'media-1', 'inc-media-1', 'common', 1, 'alice', 'pd', '{}', 'sk', 1, 'cd', '${'e'.repeat(64)}', 128, 'image/png',
         'staging/1', 'media/media-1/a.png', 'op-issue', 'op-complete', 9999999999999);
      INSERT INTO media_upload_publications (ticket_digest, operation_id, source_version, copy_digest, state)
      VALUES ('td-1', 'op-publish', 'v1', 'cd', 'published');
      INSERT INTO media_resource_completions (ticket_digest, operation_id, source_version, saved_key, source_md5, copy_digest, saved_version, saved_request_digest)
      VALUES ('td-1', 'op-complete', 'v1', 'saved/1', NULL, 'cd', 'sv1', 'srd1');
      INSERT INTO media_saved_resources
        (project_id, resource_id, incarnation, completion_operation_id, source_key, source_generation, saved_key, saved_version, sha256, size, content_type, md5, final_key)
      VALUES
        ('proj', 'media-1', 'inc-media-1', 'op-complete', 'sk', 1, 'saved/1', 'sv1', '${'e'.repeat(64)}', 128, 'image/png', NULL, 'media/media-1/a.png');
      INSERT INTO media_resource_publications
        (project_id, resource_id, incarnation, operation_id, copy_digest, public_url, public_version, request_digest, state)
      VALUES
        ('proj', 'media-1', 'inc-media-1', 'op-publish', 'cd', 'https://cdn.invalid/pub/a.png', 'pv1', 'prd1', 'published');
      INSERT INTO media_preview_leases (id, project_id, operation_id, preview_token, assets_json, expires_at_ms)
      VALUES ('lease-1', 'proj', NULL, 'home.d1', '[]', 9999999999999);
    `);

    // Apply 0044 inside an explicit transaction with PRAGMA foreign_keys = ON!
    db.exec('BEGIN');
    db.exec(step0044!.sql);
    db.exec('COMMIT');

    const tables = (db.prepare('SELECT name FROM sqlite_schema WHERE type = \'table\'').all() as { name: string }[]).map((row) => row.name);
    for (const retired of [
      'resource_mutations',
      'resource_execution',
      'resource_execution_steps',
      'resource_content_plans',
      'resource_projection_locks',
      'resource_lookup_locks',
      'resource_initializations',
      'media_upload_publications',
      'media_resource_completions',
    ]) {
      expect(tables).not.toContain(retired);
    }

    // Verify no active_operation_id column on resource_ownership
    const columns = (db.prepare('PRAGMA table_info(resource_ownership)').all() as { name: string }[]).map((c) => c.name);
    expect(columns).not.toContain('active_operation_id');

    // Verify all live rows survived
    expect(db.prepare('SELECT COUNT(*) AS n FROM resource_ownership').get()).toEqual({ n: 3 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_content_entities').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_content_versions').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_content_drafts').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_upload_tickets').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_saved_resources').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_resource_publications').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_preview_leases').get()).toEqual({ n: 1 });

    // Verify immutability triggers survived
    expect(() => db.exec('UPDATE media_upload_tickets SET content_type = \'text/plain\'')).toThrow(/immutable/i);
    expect(() => db.exec('UPDATE media_saved_resources SET size = 1')).toThrow(/immutable/i);
    expect(() => db.exec('UPDATE media_resource_publications SET public_url = \'https://evil.invalid\'')).toThrow(/immutable/i);
    expect(() => db.exec('UPDATE resource_ownership SET incarnation = \'spoof\' WHERE resource_id = \'page-1\'')).toThrow(/immutable/i);
    // Arbitrary scope jump without version bump is still blocked by resource_ownership_transition
    expect(() => db.exec('UPDATE resource_ownership SET state = \'tombstone\', scope_id = NULL WHERE resource_id = \'notes-1\'')).toThrow(/invalid resource ownership transition/i);
  });
});

describe('primary resource ownership operator port', () => {
  it('seeds idempotently and refuses conflicting backfills atomically', async () => {
    const f = await fixture();
    await f.ownership.seed([seed(), seed('r2', 'blog', 'pages/second')]);
    await f.ownership.seed([seed(), seed('r2', 'blog', 'pages/second')]);
    expect(await f.ownership.read('project', 'r1')).toMatchObject({
      projectId: 'project',
      resourceId: 'r1',
      kind: 'pages',
      lookupKey: 'pages/article',
      incarnation: 'incarnation-r1',
      scopeId: 'common',
      accessVersion: 1,
      state: 'live',
    });
    await expect(f.ownership.seed([seed('r3', 'common', 'pages/third'), seed('r4', 'common', 'pages/article')])).rejects.toBeInstanceOf(IdentityError);
    expect(await f.ownership.read('project', 'r3')).toBeNull();
  });
});

describe('SqlMediaUploads and SqlMediaResources lock-free direct CAS', () => {
  it('runs issueDirect -> completeDirect -> publishDirect end-to-end with idempotent replay', async () => {
    const f = await fixture();
    const ticket = await f.makeTicket();

    const issued = await f.uploads.issueDirect(f.check(), ticket);
    expect(issued).toEqual({
      ok: true,
      ownership: {
        projectId: 'project',
        resourceId: ticket.resourceId,
        kind: 'media',
        lookupKey: ticket.finalKey,
        incarnation: ticket.incarnation,
        scopeId: 'common',
        accessVersion: 1,
        state: 'live',
      },
    });
    expect(await f.uploads.read(ticket.ticketDigest)).toEqual(ticket);

    // Duplicate issue with same finalKey conflicts cleanly
    const dupTicket = await f.makeTicket({ finalKey: ticket.finalKey });
    expect(await f.uploads.issueDirect(f.check(), dupTicket)).toEqual({ ok: false, code: 'CONFLICT' });

    // Complete direct
    const savedKey = `saved/project/${ticket.resourceId}/${ticket.incarnation}/${ticket.sha256}`;
    const completed = await f.media.completeDirect(f.check(), {
      ticket,
      savedKey,
      savedVersion: 'etag-v1',
      md5: 'md5-abc',
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) throw new Error('expected completion');
    expect(completed.repeated).toBe(false);
    expect(completed.asset).toMatchObject({
      projectId: 'project',
      resourceId: ticket.resourceId,
      incarnation: ticket.incarnation,
      completionOperationId: ticket.publishOperationId,
      savedKey,
      savedVersion: 'etag-v1',
      sha256: ticket.sha256,
      size: ticket.size,
      type: ticket.type,
      md5: 'md5-abc',
      finalKey: ticket.finalKey,
    });
    expect(await f.media.findByLookup('project', ticket.finalKey)).toEqual(completed.asset);

    // Idempotent replay of completeDirect returns repeated: true
    const replayComplete = await f.media.completeDirect(f.check(), {
      ticket,
      savedKey,
      savedVersion: 'etag-v1',
      md5: 'md5-abc',
    });
    expect(replayComplete).toEqual({ ok: true, asset: completed.asset, repeated: true });

    // Publish direct
    const published = await f.media.publishDirect(f.check(), {
      projectId: 'project',
      resourceId: ticket.resourceId,
      incarnation: ticket.incarnation,
      accessVersion: 1,
      savedVersion: 'etag-v1',
      sha256: ticket.sha256,
      operationId: crypto.randomUUID(),
      copyDigest: 'd'.repeat(64),
      publicUrl: `https://cdn.invalid/pub/${ticket.finalKey}`,
      publicVersion: 'pub-v1',
      requestDigest: 'f'.repeat(64),
    });
    expect(published.ok).toBe(true);
    if (!published.ok) throw new Error('expected publication');
    expect(published.repeated).toBe(false);
    expect(published.publication.state).toBe('published');
    expect(published.publication.publicUrl).toBe(`https://cdn.invalid/pub/${ticket.finalKey}`);

    // Idempotent replay of publishDirect returns repeated: true
    const replayPublish = await f.media.publishDirect(f.check(), {
      projectId: 'project',
      resourceId: ticket.resourceId,
      incarnation: ticket.incarnation,
      accessVersion: 1,
      savedVersion: 'etag-v1',
      sha256: ticket.sha256,
      operationId: crypto.randomUUID(),
      copyDigest: 'd'.repeat(64),
      publicUrl: `https://cdn.invalid/pub/${ticket.finalKey}`,
      publicVersion: 'pub-v1',
      requestDigest: 'f'.repeat(64),
    });
    expect(replayPublish).toEqual({ ok: true, publication: published.publication, repeated: true });
  });

  it('rejects issueDirect, completeDirect, and publishDirect when authority or continuation is revoked or binding is missing', async () => {
    const f = await fixture();
    const ticket = await f.makeTicket();

    // Missing physical binding on 'foreign' -> FORBIDDEN
    const foreignCatalogue = new SqlProjectResourceCatalogues(f.sql);
    await foreignCatalogue.bindSource('foreign', (await foreignCatalogue.source('foreign')).sourceGeneration, f.sourceKey);
    const foreignMat = await foreignCatalogue.materialize(await foreignCatalogue.source('foreign'), f.sourceKey, [{ name: 'content.edit', target: 'resource' }], Date.now(), Date.now() + 60_000);
    const foreignTicket = await f.makeTicket({ projectId: 'foreign', scopeId: 'elsewhere', sourceGeneration: foreignMat.witness.sourceGeneration });
    expect(await f.uploads.issueDirect(f.check({ catalogue: foreignMat.witness }), foreignTicket)).toEqual({ ok: false, code: 'FORBIDDEN' });

    // Issue cleanly on 'project'
    expect((await f.uploads.issueDirect(f.check(), ticket)).ok).toBe(true);

    // Revoking uploader session immediately blocks completeDirect (even before ticket expires)
    f.db.prepare('UPDATE identity_sessions SET revoked_at = 1 WHERE id = \'session\'').run();
    expect(await f.media.completeDirect(f.check(), {
      ticket,
      savedKey: 'saved/project/x',
      savedVersion: 'v1',
      md5: null,
    })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await f.media.saved('project', ticket.resourceId)).toBeNull();

    // Restore session, complete, then test publishDirect CAS mismatch & revoked session
    f.db.prepare('UPDATE identity_sessions SET revoked_at = NULL WHERE id = \'session\'').run();
    const completed = await f.media.completeDirect(f.check(), {
      ticket,
      savedKey: `saved/project/${ticket.resourceId}/${ticket.incarnation}/${ticket.sha256}`,
      savedVersion: 'etag-v1',
      md5: null,
    });
    expect(completed.ok).toBe(true);

    // Wrong savedVersion -> CONFLICT
    expect(await f.media.publishDirect(f.check(), {
      projectId: 'project',
      resourceId: ticket.resourceId,
      incarnation: ticket.incarnation,
      accessVersion: 1,
      savedVersion: 'wrong-version',
      sha256: ticket.sha256,
      operationId: crypto.randomUUID(),
      copyDigest: 'd'.repeat(64),
      publicUrl: 'https://cdn.invalid/pub/x.png',
      publicVersion: 'pub-v1',
      requestDigest: 'f'.repeat(64),
    })).toEqual({ ok: false, code: 'CONFLICT' });

    // Revoked session -> FORBIDDEN
    f.db.prepare('UPDATE identity_sessions SET revoked_at = 1 WHERE id = \'session\'').run();
    expect(await f.media.publishDirect(f.check(), {
      projectId: 'project',
      resourceId: ticket.resourceId,
      incarnation: ticket.incarnation,
      accessVersion: 1,
      savedVersion: 'etag-v1',
      sha256: ticket.sha256,
      operationId: crypto.randomUUID(),
      copyDigest: 'd'.repeat(64),
      publicUrl: 'https://cdn.invalid/pub/x.png',
      publicVersion: 'pub-v1',
      requestDigest: 'f'.repeat(64),
    })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await f.media.publication('project', ticket.resourceId)).toBeNull();
  });
});

describe('SqlProjectMemoryPrimary lock-free direct CAS', () => {
  it('supports createDirect, confirm, moveDirect, and deleteDirect with strict authority and version CAS', async () => {
    const f = await fixture();
    const resourceId = 'notes-main';
    const incarnation = 'inc-notes-main';

    expect(await f.memory.createDirect({
      projectId: 'project',
      resourceId,
      incarnation,
      kind: PROJECT_MEMORY_KINDS.notes,
      lookupKey: 'notes/main',
      scopeId: 'common',
    }, f.memoryCheck())).toBe(true);

    // Duplicate lookupKey fails atomically
    expect(await f.memory.createDirect({
      projectId: 'project',
      resourceId: 'notes-dup',
      incarnation: 'inc-dup',
      kind: PROJECT_MEMORY_KINDS.notes,
      lookupKey: 'notes/main',
      scopeId: 'common',
    }, f.memoryCheck())).toBe(false);

    const created = (await f.memory.read('project', resourceId))!;
    expect(created).toEqual({
      projectId: 'project',
      resourceId,
      kind: 'project-notes',
      lookupKey: 'notes/main',
      incarnation,
      scopeId: 'common',
      accessVersion: 1,
      state: 'live',
    });
    expect(await f.memory.confirm(created, f.memoryCheck())).toBe(true);

    // Move scope common -> blog bumps accessVersion to 2
    const moved = await f.memory.moveDirect(created, 'blog', f.memoryCheck());
    expect(moved).toEqual({ ok: true, accessVersion: 2 });

    // Stale accessVersion=1 fails confirm, moveDirect, and deleteDirect
    expect(await f.memory.confirm(created, f.memoryCheck())).toBe(false);
    expect(await f.memory.moveDirect(created, 'common', f.memoryCheck())).toEqual({ ok: false });
    expect(await f.memory.deleteDirect(created, f.memoryCheck())).toBe(false);

    const updated = (await f.memory.read('project', resourceId))!;
    expect(updated.scopeId).toBe('blog');
    expect(updated.accessVersion).toBe(2);
    expect(await f.memory.confirm(updated, f.memoryCheck())).toBe(true);

    // Disabled source policy blocks deleteDirect
    f.db.prepare('UPDATE root_source_pins SET enabled = 0 WHERE slot = \'content\'').run();
    expect(await f.memory.deleteDirect(updated, f.memoryCheck())).toBe(false);
    f.db.prepare('UPDATE root_source_pins SET enabled = 1 WHERE slot = \'content\'').run();

    // Valid deleteDirect tombstones cleanly and bumps accessVersion to 3
    expect(await f.memory.deleteDirect(updated, f.memoryCheck())).toBe(true);
    const tombstoned = (await f.memory.read('project', resourceId))!;
    expect(tombstoned).toMatchObject({ state: 'tombstone', scopeId: null, accessVersion: 3 });
    expect(await f.memory.lookup('project', PROJECT_MEMORY_KINDS.notes, 'notes/main')).toBeNull();
    expect(await f.memory.confirm(tombstoned, f.memoryCheck())).toBe(false);
  });
});
