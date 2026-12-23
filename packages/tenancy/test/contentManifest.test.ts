import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { contentBlobOf, parseSiteManifest } from '../../content/src/manifest';
import type { IAccessProof } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../src/migrations';
import { SqlProjectResourceCatalogues } from '../src/resources/sqlCatalogue';
import { SqlContentManifest } from '../src/resources/sqlContentManifest';
import type { IResourceAuthorityCheck } from '../src/resources/model';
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

function blob(doc: unknown) {
  return contentBlobOf(doc);
}

async function createFixture() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const step of REGISTRY_MIGRATIONS) db.exec(step.sql);

  const seconds = Math.floor(Date.now() / 1000);
  db.exec(
    'INSERT INTO users (id, via, login, created_at) VALUES (\'alice\', \'test\', \'alice\', \'2026-01-01\');'
    + 'INSERT INTO projects (id, subdomain, status, ready, mode, storage_prefix, created_at) VALUES '
    + '(\'proj\', \'proj\', \'active\', 1, \'shared\', \'projects/proj/\', \'2026-01-01\'),'
    + '(\'boot\', \'boot\', \'active\', 0, \'shared\', \'projects/boot/\', \'2026-01-01\');'
    + 'INSERT INTO project_access_versions (project_id, revision) VALUES (\'proj\', 1), (\'boot\', 1);'
    + 'INSERT INTO project_scopes (project_id, id, title, title_key, created_at) VALUES '
    + '(\'proj\', \'common\', \'Common\', \'common\', \'2026-01-01\'),'
    + '(\'proj\', \'blog\', \'Blog\', \'blog\', \'2026-01-01\'),'
    + '(\'boot\', \'common\', \'Common\', \'common\', \'2026-01-01\');',
  );
  db.prepare(
    'INSERT INTO identity_sessions (id, person_id, kind, label, created_at, expires_at) '
    + 'VALUES (\'sess-1\', \'alice\', \'session\', \'Browser\', ?, ?)',
  ).run(seconds - 10, seconds + 600);

  const sql = d1Like(db);
  const catalogues = new SqlProjectResourceCatalogues(sql);
  const sourceKey = 'c'.repeat(64);
  await catalogues.bindSource('proj', (await catalogues.source('proj')).sourceGeneration, sourceKey);
  const materialized = await catalogues.materialize(
    await catalogues.source('proj'),
    sourceKey,
    [{ name: 'content.edit', target: 'resource' }, { name: 'content.publish', target: 'resource' }],
    Date.now(),
    Date.now() + 60_000,
  );

  let proof: IAccessProof = {
    issuer: 'https://identity.invalid',
    audience: 'mosetta:test',
    personId: 'alice',
    sessionId: 'sess-1',
    tokenId: 'tok-1',
    kind: 'session',
    issuedAt: seconds - 1,
    expiresAt: seconds + 300,
    via: [],
  };

  const manifest = new SqlContentManifest(sql);

  function authority(overrides: Partial<IResourceAuthorityCheck> = {}): IResourceAuthorityCheck {
    const now = Date.now();
    const accessRevision = Number(
      (db.prepare('SELECT revision FROM project_access_versions WHERE project_id = \'proj\'').get() as { revision: number }).revision,
    );
    return {
      catalogue: materialized.witness,
      proof: { ...proof },
      accessRevision,
      checkedAtMs: now,
      decisionDeadlineMs: now + 30_000,
      sourceDeadlineMs: now + 60_000,
      cacheable: true,
      ceilingDigest: 'b'.repeat(64),
      ...overrides,
    };
  }

  function setProof(fields: Partial<IAccessProof>): void {
    proof = { ...proof, ...fields };
  }

  return { db, sql, manifest, authority, setProof, catalogues, sourceKey };
}

describe('SqlContentManifest.seedInitial and buildManifest roundtrip', () => {
  it('reads the same listing metadata in one snapshot without materializing document references', async () => {
    const f = await createFixture();
    const doc = blob({ id: 'root', reference: '@mosetta/ui-kit-react@1.0.0/page', pattern: '/', children: [] });
    const link = { blobKey: doc.key, blobSha256: doc.sha256 };
    await f.manifest.seedInitial({
      projectId: 'boot', generation: 'list-generation',
      entities: [
        {
          kind: 'pages', name: 'home', resourceId: 'home', incarnation: 'inc-home', scopeId: 'common',
          liveRev: 2, names: { 1: 'Old', 2: 'Current' },
          versions: [
            { ...link, rev: 1, status: 'archived', pattern: '/old' },
            { ...link, rev: 2, status: 'published', pattern: '/live' },
            { ...link, rev: 3, status: 'archived', pattern: '/later' },
          ],
          drafts: [
            { ...link, draftId: 'draft-list2', seq: 3, baseRev: 1, title: 'Список "А"', pattern: '/later' },
            { ...link, draftId: 'draft-list1', seq: 1, baseRev: null, pattern: '/' },
          ],
        },
        { kind: 'prefabs', name: 'card', resourceId: 'card', incarnation: 'inc-card', scopeId: 'common', type: 'unit' },
      ],
    });
    let queries = 0;
    const reader = new SqlContentManifest({
      ...f.sql, prepare(query) {
        queries++;
        expect(query).not.toMatch(/blob_key|blob_sha256|roots_entry_json/);
        return f.sql.prepare(query);
      },
    });
    const summaries = await reader.listSummaries('boot');
    expect(queries).toBe(1);
    const full = await f.manifest.listAllEntities('boot');
    expect(summaries.map(item => item.meta)).toEqual(full.map(item => item.meta));
    expect(summaries.map(item => item.ownership)).toEqual(full.map(item => item.ownership));
    const [home, card] = summaries;
    expect(home.livePattern).toBe('/live');
    expect(home.meta.versions).toEqual({ 1: 'archived', 2: 'published', 3: 'archived' });
    expect(home.drafts).toHaveLength(2);
    expect(home.drafts).toEqual(expect.arrayContaining([
      { draftId: 'draft-list2', seq: 3, baseRev: 1, title: 'Список "А"', pattern: '/later', createdAt: null },
      { draftId: 'draft-list1', seq: 1, baseRev: null, title: null, pattern: '/', createdAt: null },
    ]));
    expect(card).toMatchObject({ livePattern: null, drafts: [], meta: { versions: {}, type: 'unit' } });
    expect(await reader.listSummaries('boot', 'prefabs')).toEqual([card]);
    expect(await reader.listSummaries('proj')).toEqual([]);
    await expect(reader.listSummaries('')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(reader.listSummaries('boot', 'invalid' as 'pages')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(queries).toBe(3);
  });

  it('uses a single revision even when a publication commits between database requests', async () => {
    const f = await createFixture();
    await f.manifest.seedInitial({ projectId: 'boot', revision: 1, generation: 'previous', gone: ['/old'], entities: [] });
    let committed = false;
    const afterRead = <T>(result: Promise<T>): Promise<T> => {
      if (!committed) {
        f.db.exec(`BEGIN;
          UPDATE project_content_heads SET revision=2, generation='next' WHERE project_id='boot';
          DELETE FROM project_content_gone WHERE project_id='boot';
          INSERT INTO project_content_gone (project_id, pattern) VALUES ('boot', '/new');
          COMMIT;`);
        committed = true;
      }
      return result;
    };
    const reader = new SqlContentManifest({
      ...f.sql,
      prepare(query) {
        const prepared = f.sql.prepare(query);
        return {
          ...prepared,
          bind(...args) {
            const bound = prepared.bind(...args);
            return {
              ...bound,
              first: <T>() => afterRead(bound.first<T>()),
              all: <T>() => afterRead(bound.all<T>()),
            };
          },
        };
      },
    });

    expect(await reader.buildManifest('boot')).toMatchObject({ revision: 1, generation: 'previous', gone: ['/old'] });
    expect(await reader.buildManifest('boot')).toMatchObject({ revision: 2, generation: 'next', gone: ['/new'] });
  });

  it('seeds a ready=0 project atomically and roundtrips through parseSiteManifest', async () => {
    const f = await createFixture();
    const homeBlob = blob({ id: 'root', reference: '@mosetta/ui-kit-react@1.0.0/page', pattern: '/', children: [] });
    const cardBlob = blob({ root: { id: 'r', reference: '@mosetta/ui-kit-react@1.0.0/box', children: [] } });
    const draftBlob = blob({ id: 'root', reference: '@mosetta/ui-kit-react@1.0.0/page', pattern: '/', children: [], seq: 1 });

    const seeded = await f.manifest.seedInitial({
      projectId: 'boot',
      generation: 'gen-init',
      config: { namespace: 'boot', languages: ['en', 'ru'], ignoredQueryParams: ['utm_source'] },
      icon: { tag: 'icon_abc123', type: 'image/svg+xml' },
      gone: ['/legacy'],
      entities: [
        {
          resourceId: 'res-home',
          incarnation: 'inc-home',
          scopeId: 'common',
          kind: 'pages',
          name: 'home',
          liveRev: 1,
          locked: false,
          names: { 1: 'Launch' },
          versions: [
            {
              rev: 1,
              status: 'published',
              blobKey: homeBlob.key,
              blobSha256: homeBlob.sha256,
              pattern: '/',
              rootsEntry: { root: '@mosetta/ui-kit-react@1.0.0/page', refs: ['@mosetta/ui-kit-react@1.0.0/page'] },
            },
          ],
          drafts: [
            {
              draftId: 'draft-init1',
              seq: 1,
              baseRev: 1,
              blobKey: draftBlob.key,
              blobSha256: draftBlob.sha256,
              createdAt: '2026-01-01T00:00:00.000Z',
              title: 'Initial draft',
              pattern: '/',
            },
          ],
        },
        {
          resourceId: 'res-card',
          incarnation: 'inc-card',
          scopeId: 'common',
          kind: 'prefabs',
          name: 'heroCard',
          liveRev: 1,
          type: 'unit',
          versions: [
            {
              rev: 1,
              status: 'published',
              blobKey: cardBlob.key,
              blobSha256: cardBlob.sha256,
              rootsEntry: { refs: ['@mosetta/ui-kit-react@1.0.0/box'] },
            },
          ],
        },
      ],
    });

    expect(seeded.version).toBe(1);
    expect(seeded.revision).toBe(1);
    expect(seeded.generation).toBe('gen-init');
    expect(seeded.icon).toEqual({ tag: 'icon_abc123', type: 'image/svg+xml' });
    expect(seeded.config).toEqual({ namespace: 'boot', languages: ['en', 'ru'], ignoredQueryParams: ['utm_source'] });
    expect(seeded.routes).toEqual([{ pattern: '/', name: 'home', rev: 1, blob: homeBlob.key }]);
    expect(seeded.gone).toEqual(['/legacy']);
    expect(seeded.prefabs).toEqual({ heroCard: { rev: 1, blob: cardBlob.key, type: 'unit' } });
    expect(seeded.roots).toEqual({
      v: 1,
      pages: { home: { root: '@mosetta/ui-kit-react@1.0.0/page', refs: ['@mosetta/ui-kit-react@1.0.0/page'] } },
      prefabs: { heroCard: { refs: ['@mosetta/ui-kit-react@1.0.0/box'] } },
    });

    const parsed = parseSiteManifest(JSON.parse(JSON.stringify(seeded)));
    expect(parsed).toEqual(seeded);

    const head = await f.manifest.readHead('boot');
    expect(head).toMatchObject({ projectId: 'boot', revision: 1, syncedRevision: 0, manifestEtag: null });
    expect(await f.manifest.liveRoutes('boot')).toEqual(seeded.routes);
    expect(await f.manifest.readDraft('boot', 'pages', 'home', 'draft-init1')).toMatchObject({
      draftId: 'draft-init1',
      seq: 1,
      baseRev: 1,
      blobKey: draftBlob.key,
      title: 'Initial draft',
    });
    expect(await f.manifest.readVersion('boot', 'pages', 'home', 1)).toMatchObject({
      rev: 1,
      status: 'published',
      blobKey: homeBlob.key,
      pattern: '/',
    });
  });

  it('refuses seedInitial on a ready=1 project with zero partial writes', async () => {
    const f = await createFixture();
    const homeBlob = blob({ id: 'root', pattern: '/' });
    await expect(f.manifest.seedInitial({
      projectId: 'proj',
      generation: 'gen-bad',
      entities: [
        {
          resourceId: 'res-1',
          incarnation: 'inc-1',
          scopeId: 'common',
          kind: 'pages',
          name: 'home',
          liveRev: 1,
          versions: [{ rev: 1, status: 'published', blobKey: homeBlob.key, blobSha256: homeBlob.sha256, pattern: '/' }],
        },
      ],
    })).rejects.toMatchObject({ status: 503 });

    expect(await f.manifest.readHead('proj')).toBeNull();
    expect(await f.manifest.listEntities('proj', 'pages')).toEqual([]);
  });
});

describe('SqlContentManifest full content lifecycle', () => {
  it('supports create -> saveDraft (with seq CAS) -> fork -> discard -> publish -> move -> delete -> recreate', async () => {
    const f = await createFixture();
    const b1 = blob({ v: 1 });
    const b2 = blob({ v: 2 });
    const b3 = blob({ v: 3 });
    const bFork = blob({ v: 'fork' });
    const bPub1 = blob({ pub: 1 });
    const bPub2 = blob({ pub: 2 });

    // Create page with initial draft
    const created = await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      scopeId: 'common',
      kind: 'pages',
      name: 'about',
      initialDraft: {
        draftId: 'draft-main1',
        blobKey: b1.key,
        blobSha256: b1.sha256,
        createdAt: '2026-01-01T00:00:00.000Z',
        pattern: '/about',
      },
    });
    expect(created).toMatchObject({
      ok: true,
      draftId: 'draft-main1',
      ownership: { projectId: 'proj', resourceId: 'page-1', kind: 'pages', lookupKey: 'pages/about', accessVersion: 1, state: 'live' },
    });

    // Duplicate live name rejected with EXISTS
    const dup = await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-dup',
      incarnation: 'inc-dup',
      scopeId: 'common',
      kind: 'pages',
      name: 'about',
    });
    expect(dup).toEqual({ ok: false, code: 'EXISTS' });

    // Unknown scope rejected with NOT_FOUND
    const badScope = await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-bad-scope',
      incarnation: 'inc-bad-scope',
      scopeId: 'nonexistent',
      kind: 'pages',
      name: 'contact',
    });
    expect(badScope).toEqual({ ok: false, code: 'NOT_FOUND' });

    // saveDraft CAS: seq 1 -> 2 succeeds; stale seq 1 fails with CONFLICT + currentSeq: 2
    const save2 = await f.manifest.saveDraft(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      draftId: 'draft-main1',
      expectedSeq: 1,
      blobKey: b2.key,
      blobSha256: b2.sha256,
      title: 'Edited',
    });
    expect(save2).toEqual({ ok: true, seq: 2 });

    const staleSave = await f.manifest.saveDraft(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      draftId: 'draft-main1',
      expectedSeq: 1,
      blobKey: b3.key,
      blobSha256: b3.sha256,
    });
    expect(staleSave).toEqual({ ok: false, code: 'CONFLICT', currentSeq: 2 });

    // forkDraft + duplicate fork rejection + discardDraft
    const forked = await f.manifest.forkDraft(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      draftId: 'draft-fork1',
      blobKey: bFork.key,
      blobSha256: bFork.sha256,
    });
    expect(forked).toEqual({ ok: true, draftId: 'draft-fork1', seq: 1 });

    const dupFork = await f.manifest.forkDraft(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      draftId: 'draft-fork1',
      blobKey: bFork.key,
      blobSha256: bFork.sha256,
    });
    expect(dupFork).toEqual({ ok: false, code: 'EXISTS' });

    expect(await f.manifest.discardDraft(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      draftId: 'draft-fork1',
    })).toEqual({ ok: true });
    expect(await f.manifest.discardDraft(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      draftId: 'draft-fork1',
    })).toEqual({ ok: false, code: 'NOT_FOUND' });

    // Seed a gone entry for /about to verify publish clears it
    f.db.prepare('INSERT INTO project_content_gone (project_id, pattern) VALUES (?, ?)').run('proj', '/about');

    const stalePublish = await f.manifest.publish(f.authority(), {
      projectId: 'proj', resourceId: 'page-1', incarnation: 'inc-1', accessVersion: 1,
      blobKey: bPub1.key, blobSha256: bPub1.sha256, pattern: '/about', generation: 'stale',
      draftId: 'draft-main1', expectedDraftSeq: 1,
    });
    expect(stalePublish).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect((await f.manifest.readDraft('proj', 'pages', 'about', 'draft-main1'))?.seq).toBe(2);

    // Publish rev 1 from draft-main1
    const pub1 = await f.manifest.publish(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      blobKey: bPub1.key,
      blobSha256: bPub1.sha256,
      pattern: '/about',
      rootsEntry: { root: '@mosetta/ui-kit-react@1.0.0/page', refs: ['@mosetta/ui-kit-react@1.0.0/hero'] },
      generation: 'gen-1',
      draftId: 'draft-main1', expectedDraftSeq: 2,
      title: 'First release',
    });
    expect(pub1.ok).toBe(true);
    if (!pub1.ok) throw new Error('expected publish 1');
    expect(pub1.rev).toBe(1);
    expect(pub1.revision).toBe(1);
    expect(pub1.generation).toBe('gen-1');
    expect(pub1.manifest.routes).toEqual([{ pattern: '/about', name: 'about', rev: 1, blob: bPub1.key }]);
    expect(pub1.manifest.gone).toEqual([]);
    expect(await f.manifest.readDraft('proj', 'pages', 'about', 'draft-main1')).toBeNull();

    // Publish rev 2 directly: rev 1 archived, rev 2 published, names preserved
    const pub2 = await f.manifest.publish(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      blobKey: bPub2.key,
      blobSha256: bPub2.sha256,
      pattern: '/about-us',
      rootsEntry: { root: '@mosetta/ui-kit-react@1.0.0/page', refs: [] },
      generation: 'gen-2',
      title: 'Second release',
    });
    expect(pub2.ok).toBe(true);
    if (!pub2.ok) throw new Error('expected publish 2');
    expect(pub2.rev).toBe(2);
    expect(pub2.revision).toBe(2);
    const entityAfterPub2 = await f.manifest.readEntity('proj', 'pages', 'about');
    expect(entityAfterPub2?.meta).toEqual({
      scopeId: 'common',
      accessVersion: 1,
      live: 2,
      versions: { 1: 'archived', 2: 'published' },
      names: { 1: 'First release', 2: 'Second release' },
    });

    // Publishing with missing draftId rolls back cleanly without archiving rev 2
    const badPub = await f.manifest.publish(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      blobKey: b3.key,
      blobSha256: b3.sha256,
      pattern: '/about-us',
      generation: 'gen-bad',
      draftId: 'draft-missing',
    });
    expect(badPub).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect((await f.manifest.readVersion('proj', 'pages', 'about', 2))?.status).toBe('published');
    expect((await f.manifest.readHead('proj'))?.revision).toBe(2);

    // Create a second page so we can test move name collision
    await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-2',
      incarnation: 'inc-2',
      scopeId: 'common',
      kind: 'pages',
      name: 'team',
    });
    const moveDup = await f.manifest.moveEntity(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      scopeId: 'blog',
      name: 'team',
      generation: 'gen-dup',
    });
    expect(moveDup).toEqual({ ok: false, code: 'EXISTS' });

    // Move page-1 to scope=blog and rename to company (zero blob copy!)
    const moved = await f.manifest.moveEntity(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      scopeId: 'blog',
      name: 'company',
      generation: 'gen-3',
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) throw new Error('expected move');
    expect(moved.accessVersion).toBe(2);
    expect(moved.wasLive).toBe(true);
    expect(moved.revision).toBe(3);
    expect(moved.manifest.routes).toEqual([{ pattern: '/about-us', name: 'company', rev: 2, blob: bPub2.key }]);
    expect(moved.manifest.roots.pages.company).toEqual({ root: '@mosetta/ui-kit-react@1.0.0/page', refs: [] });
    expect(moved.manifest.roots.pages.about).toBeUndefined();
    expect(await f.manifest.readEntity('proj', 'pages', 'about')).toBeNull();
    expect((await f.manifest.readEntity('proj', 'pages', 'company'))?.ownership).toMatchObject({
      scopeId: 'blog',
      lookupKey: 'pages/company',
      accessVersion: 2,
    });

    // Stale accessVersion=1 is now rejected on save/move/delete
    expect(await f.manifest.saveDraft(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 1,
      draftId: 'draft-new1',
      expectedSeq: 0,
      blobKey: b1.key,
      blobSha256: b1.sha256,
    })).toEqual({ ok: false, code: 'CONFLICT' });

    // Moving an unpublished entity bumps accessVersion but NOT head revision
    const movedDraftOnly = await f.manifest.moveEntity(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-2',
      incarnation: 'inc-2',
      accessVersion: 1,
      scopeId: 'blog',
      generation: 'gen-noop',
    });
    expect(movedDraftOnly.ok).toBe(true);
    if (movedDraftOnly.ok) {
      expect(movedDraftOnly.wasLive).toBe(false);
      expect(movedDraftOnly.accessVersion).toBe(2);
      expect(movedDraftOnly.revision).toBe(3);
    }

    // Delete live page-1: tombstones ownership, marks deleted=1, adds /about-us to gone, bumps revision
    const deleted = await f.manifest.deleteEntity(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 2,
      generation: 'gen-4',
    });
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) throw new Error('expected delete');
    expect(deleted.wasLive).toBe(true);
    expect(deleted.revision).toBe(4);
    expect(deleted.manifest.routes).toEqual([]);
    expect(deleted.manifest.gone).toEqual(['/about-us']);
    const tombstoned = await f.manifest.readEntityById('proj', 'page-1');
    expect(tombstoned?.deleted).toBe(true);
    expect(tombstoned?.ownership).toMatchObject({ state: 'tombstone', scopeId: null, accessVersion: 3 });

    // Deleting an already-tombstoned entity returns NOT_FOUND
    expect(await f.manifest.deleteEntity(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-1',
      incarnation: 'inc-1',
      accessVersion: 3,
      generation: 'gen-5',
    })).toEqual({ ok: false, code: 'NOT_FOUND' });

    // Recreating a brand-new entity at the deleted name 'company' succeeds cleanly
    const recreated = await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-3',
      incarnation: 'inc-3',
      scopeId: 'common',
      kind: 'pages',
      name: 'company',
    });
    expect(recreated.ok).toBe(true);

    // Direct SQL spoof of resource_ownership lookup_key without entity update still throws!
    expect(() => f.db.exec('UPDATE resource_ownership SET lookup_key = \'pages/spoof\' WHERE resource_id = \'page-3\'')).toThrow();
  });

  it('enforces locked entities and frozen routes', async () => {
    const f = await createFixture();
    const b1 = blob({ locked: true });
    const b2 = blob({ other: true });

    await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'locked-page',
      incarnation: 'inc-locked',
      scopeId: 'common',
      kind: 'pages',
      name: 'workbench',
      locked: false,
    });
    await f.manifest.publish(f.authority(), {
      projectId: 'proj',
      resourceId: 'locked-page',
      incarnation: 'inc-locked',
      accessVersion: 1,
      blobKey: b1.key,
      blobSha256: b1.sha256,
      pattern: '/workbench',
      generation: 'gen-l1',
    });
    await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'hijack-page',
      incarnation: 'inc-hijack',
      scopeId: 'common',
      kind: 'pages',
      name: 'hijack',
    });
    const otherPublication = {
      projectId: 'proj',
      resourceId: 'hijack-page',
      incarnation: 'inc-hijack',
      accessVersion: 1,
      blobKey: b2.key,
      blobSha256: b2.sha256,
      pattern: '/workbench',
      generation: 'gen-hijack',
    };
    expect(await f.manifest.publish(f.authority(), otherPublication)).toEqual({ ok: false, code: 'CONFLICT' });
    f.db.prepare('UPDATE project_content_entities SET locked = 1 WHERE project_id = ? AND resource_id = ?').run('proj', 'locked-page');

    // Locked entity refuses saveDraft, move, delete, publish
    expect(await f.manifest.saveDraft(f.authority(), {
      projectId: 'proj',
      resourceId: 'locked-page',
      incarnation: 'inc-locked',
      accessVersion: 1,
      draftId: 'draft-lock1',
      expectedSeq: 0,
      blobKey: b2.key,
      blobSha256: b2.sha256,
    })).toEqual({ ok: false, code: 'LOCKED' });
    expect(await f.manifest.moveEntity(f.authority(), {
      projectId: 'proj',
      resourceId: 'locked-page',
      incarnation: 'inc-locked',
      accessVersion: 1,
      scopeId: 'blog',
      generation: 'gen-l2',
    })).toEqual({ ok: false, code: 'LOCKED' });
    expect(await f.manifest.deleteEntity(f.authority(), {
      projectId: 'proj',
      resourceId: 'locked-page',
      incarnation: 'inc-locked',
      accessVersion: 1,
      generation: 'gen-l3',
    })).toEqual({ ok: false, code: 'LOCKED' });

    expect(await f.manifest.publish(f.authority(), otherPublication)).toEqual({ ok: false, code: 'LOCKED' });
  });

  it('supports setIcon, removeIcon, updateConfig, bumpGeneration, and monotonic markManifestSynced', async () => {
    const f = await createFixture();

    const r1 = await f.manifest.setIcon(f.authority(), {
      projectId: 'proj',
      tag: 'fav_001',
      type: 'image/png',
      generation: 'gen-i1',
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) throw new Error('expected setIcon');
    expect(r1.revision).toBe(1);
    expect(r1.manifest.icon).toEqual({ tag: 'fav_001', type: 'image/png' });

    const r2 = await f.manifest.updateConfig(f.authority(), {
      projectId: 'proj',
      config: { namespace: 'proj', ignoredQueryParams: ['fbclid'] },
      generation: 'gen-i2',
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) throw new Error('expected updateConfig');
    expect(r2.revision).toBe(2);
    expect(r2.manifest.config).toEqual({ namespace: 'proj', ignoredQueryParams: ['fbclid'] });
    expect(r2.manifest.icon).toEqual({ tag: 'fav_001', type: 'image/png' });

    const r3 = await f.manifest.removeIcon(f.authority(), {
      projectId: 'proj',
      generation: 'gen-i3',
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) throw new Error('expected removeIcon');
    expect(r3.revision).toBe(3);
    expect(r3.manifest.icon).toBeNull();

    const r4 = await f.manifest.bumpGeneration(f.authority(), {
      projectId: 'proj',
      generation: 'gen-i4',
    });
    expect(r4.ok).toBe(true);
    if (!r4.ok) throw new Error('expected bumpGeneration');
    expect(r4.revision).toBe(4);
    expect(r4.generation).toBe('gen-i4');

    // Monotonic sync tracking
    expect(await f.manifest.markManifestSynced('proj', 4, '"etag-4"')).toBe(true);
    expect(await f.manifest.markManifestSynced('proj', 3, '"etag-3"')).toBe(false);
    expect(await f.manifest.markManifestSynced('proj', 4, '"etag-4-dup"')).toBe(false);
    expect(await f.manifest.readHead('proj')).toMatchObject({ syncedRevision: 4, manifestEtag: '"etag-4"' });
  });
});

describe('SqlContentManifest live SQLite authority security invariants', () => {
  it.each([
    'revoked-session',
    'expired-session',
    'stale-access-revision',
    'stale-source-generation',
    'expired-decision',
    'expired-source',
    'suspended-project',
    'disabled-source-policy',
  ] as const)('fails closed with FORBIDDEN and zero partial writes on %s', async (scenario) => {
    const f = await createFixture();
    const auth = f.authority(
      scenario === 'disabled-source-policy'
        ? {
          sourcePolicy: {
            slot: 'content',
            deploymentId: 'origin-policy-v1',
            revision: 1,
            pinId: '0000000000000000000000000000000000000000000000000000000000000001',
          },
        }
        : scenario === 'expired-decision'
          ? { checkedAtMs: Date.now() - 2000, decisionDeadlineMs: Date.now() - 1000, sourceDeadlineMs: Date.now() + 30_000 }
          : scenario === 'expired-source'
            ? { checkedAtMs: Date.now() - 2000, decisionDeadlineMs: Date.now() + 30_000, sourceDeadlineMs: Date.now() - 1000 }
            : {},
    );

    if (scenario === 'revoked-session') f.db.exec('UPDATE identity_sessions SET revoked_at = created_at WHERE id = \'sess-1\'');
    if (scenario === 'expired-session') f.db.exec('UPDATE identity_sessions SET expires_at = created_at + 1 WHERE id = \'sess-1\'');
    if (scenario === 'stale-access-revision') f.db.exec('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = \'proj\'');
    if (scenario === 'stale-source-generation') f.db.exec('UPDATE project_resource_catalogues SET source_generation = source_generation + 1 WHERE project_id = \'proj\'');
    if (scenario === 'suspended-project') f.db.exec('UPDATE projects SET status = \'suspended\' WHERE id = \'proj\'');
    if (scenario === 'disabled-source-policy') f.db.exec('UPDATE root_source_deployments SET enabled = 0 WHERE deployment_id = \'origin-policy-v1\'');

    const b1 = blob({ test: scenario });
    const res = await f.manifest.create(auth, {
      projectId: 'proj',
      resourceId: 'sec-1',
      incarnation: 'inc-sec-1',
      scopeId: 'common',
      kind: 'pages',
      name: 'secretPage',
      initialDraft: { draftId: 'draft-sec01', blobKey: b1.key, blobSha256: b1.sha256 },
    });
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_ownership WHERE project_id = \'proj\'').get()).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_content_entities WHERE project_id = \'proj\'').get()).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_content_drafts WHERE project_id = \'proj\'').get()).toEqual({ n: 0 });

    const iconRes = await f.manifest.setIcon(auth, { projectId: 'proj', tag: 'bad_1', type: 'image/png', generation: 'gen-x' });
    expect(iconRes).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await f.manifest.readHead('proj')).toBeNull();
  });

  it('rejects revoked leaf and ancestor grants in a delegated program grant chain', async () => {
    const f = await createFixture();
    const baseProof = f.authority().proof;
    f.db.exec('UPDATE identity_sessions SET kind = \'program\', grant_id = \'root-grant\' WHERE id = \'sess-1\'');
    const insertGrant = f.db.prepare(
      'INSERT INTO identity_grants (id, person_id, session_id, kind, audience, ceiling, issued_at, expires_at, parent_id, parent_token_id) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertGrant.run('root-grant', 'alice', 'sess-1', 'program', baseProof.audience, '[]', baseProof.issuedAt - 2, baseProof.expiresAt + 20, null, null);
    insertGrant.run('leaf-grant', 'alice', 'sess-1', 'delegated', baseProof.audience, '[]', baseProof.issuedAt, baseProof.expiresAt, 'root-grant', 'parent-tok');
    f.setProof({ kind: 'delegated', grantId: 'leaf-grant', parentTokenId: 'parent-tok' });

    // Valid delegated grant succeeds
    expect((await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'del-1',
      incarnation: 'inc-del-1',
      scopeId: 'common',
      kind: 'pages',
      name: 'delegatedOk',
    })).ok).toBe(true);

    // Revoking ancestor root-grant immediately fails closed
    f.db.exec('UPDATE identity_grants SET revoked_at = issued_at WHERE id = \'root-grant\'');
    expect(await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'del-2',
      incarnation: 'inc-del-2',
      scopeId: 'common',
      kind: 'pages',
      name: 'delegatedFail',
    })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await f.manifest.readEntity('proj', 'pages', 'delegatedFail')).toBeNull();
  });
});

describe('SqlContentManifest.createPreviewLeaseDirect', () => {
  it('inserts an immutable preview lease without locking resource_ownership and fails closed on stale version or revocation', async () => {
    const f = await createFixture();
    await f.manifest.create(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-preview',
      incarnation: 'inc-preview',
      scopeId: 'common',
      kind: 'pages',
      name: 'previewPage',
    });

    const leaseId1 = '1'.repeat(64);
    const asset = {
      resourceId: 'media-1',
      incarnation: 'inc-media-1',
      accessVersion: 1,
      version: 'v1',
      sha256: 'a'.repeat(64),
    };
    const expiresAtMs = Date.now() + 60_000;

    f.db.prepare('INSERT INTO resource_ownership VALUES (?,?,?,?,?,?,?,?)')
      .run('proj', asset.resourceId, 'media', 'media/fixture.png', asset.incarnation, 'common', 1, 'live');
    f.db.prepare('INSERT INTO media_saved_resources VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('proj', asset.resourceId, asset.incarnation, 'completed-media', 'source', 1, 'saved/ref', asset.version, asset.sha256, 1, 'image/png', null, 'media/fixture.png');
    const staleAsset = await f.manifest.createPreviewLeaseDirect(f.authority(), {
      leaseId: '4'.repeat(64), projectId: 'proj', pageResourceId: 'page-preview', pageIncarnation: 'inc-preview',
      pageAccessVersion: 1, previewToken: 'previewPage.d1', assets: [{ ...asset, version: 'unavailable' }], expiresAtMs,
    });
    expect(staleAsset.ok).toBe(false);
    const issued = await f.manifest.createPreviewLeaseDirect(f.authority(), {
      leaseId: leaseId1,
      projectId: 'proj',
      pageResourceId: 'page-preview',
      pageIncarnation: 'inc-preview',
      pageAccessVersion: 1,
      previewToken: 'previewPage.d1',
      assets: [asset],
      expiresAtMs,
    });
    expect(issued).toEqual({ ok: true, leaseId: leaseId1 });

    // Verify live ownership and lease row persisted with operation_id = NULL
    const entity = await f.manifest.readEntityById('proj', 'page-preview');
    expect(entity?.ownership.state).toBe('live');
    const leaseRow = f.db.prepare('SELECT id, project_id, operation_id, preview_token, expires_at_ms FROM media_preview_leases WHERE id = ?').get(leaseId1);
    expect(leaseRow).toEqual({
      id: leaseId1,
      project_id: 'proj',
      operation_id: null,
      preview_token: 'previewPage.d1',
      expires_at_ms: expiresAtMs,
    });

    // Immutability trigger on media_preview_leases remains active
    expect(() => f.db.prepare('UPDATE media_preview_leases SET preview_token = \'spoof\' WHERE id = ?').run(leaseId1)).toThrow();

    // Move page to bump accessVersion -> stale pageAccessVersion=1 fails with CONFLICT
    await f.manifest.moveEntity(f.authority(), {
      projectId: 'proj',
      resourceId: 'page-preview',
      incarnation: 'inc-preview',
      accessVersion: 1,
      scopeId: 'blog',
      generation: 'gen-m1',
    });
    const staleLease = await f.manifest.createPreviewLeaseDirect(f.authority(), {
      leaseId: '2'.repeat(64),
      projectId: 'proj',
      pageResourceId: 'page-preview',
      pageIncarnation: 'inc-preview',
      pageAccessVersion: 1,
      previewToken: 'previewPage.d1',
      assets: [asset],
      expiresAtMs,
    });
    expect(staleLease).toEqual({ ok: false, code: 'CONFLICT' });

    // Revoked session fails with FORBIDDEN even with fresh accessVersion=2
    const authSnapshot = f.authority();
    f.db.exec('UPDATE identity_sessions SET revoked_at = created_at WHERE id = \'sess-1\'');
    const revokedLease = await f.manifest.createPreviewLeaseDirect(authSnapshot, {
      leaseId: '3'.repeat(64),
      projectId: 'proj',
      pageResourceId: 'page-preview',
      pageIncarnation: 'inc-preview',
      pageAccessVersion: 2,
      previewToken: 'previewPage.d1',
      assets: [asset],
      expiresAtMs,
    });
    expect(revokedLease).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM media_preview_leases').get()).toEqual({ n: 1 });
  });
});
