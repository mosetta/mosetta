import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { IdentityError, ProjectCataloguePolicy } from '../../identity/src/identity';
import type { IAccessProof, IIdentityContinuation } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../src/migrations';
import { SqlProjectResourceCatalogues } from '../src/resources/sqlCatalogue';
import { SqlResourceOwnership } from '../src/resources/sqlOwnership';
import { SqlMediaUploads } from '../src/resources/sqlMediaUploads';
import type { IMediaTicketRecord } from '../src/resources/sqlMediaUploads';
import { SqlMediaResources } from '../src/resources/sqlMediaResources';
import { MEDIA_BINDING_COLUMNS, mediaBindingValues, mediaStorageFingerprint } from '../src/resources/sqlMediaStorageBindings';
import { PROJECT_MEMORY_KINDS, SqlProjectMemoryPrimary } from '../src/resources/sqlProjectMemory';
import type { IProjectMemorySqlCheck } from '../src/resources/sqlProjectMemory';
import type { IResourceAuthorityCheck, IResourceSeed } from '../src/resources/model';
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
