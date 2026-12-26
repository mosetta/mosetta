import type { IWorkerLoader } from '@mosetta/server/types';
import { SqlRegistry } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { authorityFixture } from '../../unit-tests/platform/contentExecutorFixture';
import { IdentitySessionManager } from '@mosetta/identity';
import { RootContentController } from '../src/authorities/content/contentController';
import {
  SETTINGS_MIGRATE_PATH,
  handleSettingsMigrationRequest,
} from '../src/authorities/content/migrationIsolateRunner';
import {
  UPGRADE_BATCH_ACTIONS,
  executeUpgradeBatchCommand,
  handleAuthorizedUpgradeBatchCommand,
} from '../src/authorities/content/upgradeBatchCommands';
import { tryHostEditorDoor } from '../src/host/hostDoors';
import type { IHostConfig } from '../src/host/hostConfigTypes';

describe('migrationIsolateRunner & upgradeBatchCommands (PM-0003 / PM-0143)', () => {
  it('validates requests, enforces body limit, sanitizes 500 errors, and invokes IWorkerLoader with globalOutbound: null', async () => {
    expect(SETTINGS_MIGRATE_PATH).toBe('/__mosetta__/content/migrate');

    const wrongMethod = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', { method: 'GET' }),
      null,
    );
    expect(wrongMethod.status).toBe(405);

    const noLoader = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', { method: 'POST', body: '{}' }),
      null,
    );
    expect(noLoader.status).toBe(503);

    let capturedConfig: Record<string, unknown> | null = null;
    const loader: IWorkerLoader = {
      get: (_key, factory) => {
        capturedConfig = factory() as unknown as Record<string, unknown>;
        return {
          getEntrypoint: () => ({
            fetch: vi.fn(() => Promise.resolve(Response.json({
              ok: true,
              results: [{ id: 'n1', ok: true, settings: { heading: 'Hello' }, appliedSteps: ['2.0.0'] }],
            }))),
          }),
        };
      },
    };

    const tooLarge = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', {
        method: 'POST',
        body: 'x'.repeat(1024 * 1024 + 16),
      }),
      loader,
    );
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: { code: 'TOO_LARGE' } });

    const badJson = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', { method: 'POST', body: '{bad' }),
      loader,
    );
    expect(badJson.status).toBe(400);

    const badBody = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', {
        method: 'POST',
        body: JSON.stringify({ migrationsCode: '', items: [] }),
      }),
      loader,
    );
    expect(badBody.status).toBe(400);

    const badItem = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', {
        method: 'POST',
        body: JSON.stringify({ migrationsCode: 'export const migrations = {};', items: [{ id: 123 }] }),
      }),
      loader,
    );
    expect(badItem.status).toBe(400);

    const okRes = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', {
        method: 'POST',
        body: JSON.stringify({
          migrationsCode: 'export const migrations = { "2.0.0": (s) => ({ heading: s.title }) };',
          items: [{ id: 'n1', fromVersion: '1.0.0', toVersion: '2.0.0', settings: { title: 'Hello' } }],
        }),
      }),
      loader,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      results: [{ id: 'n1', ok: true, settings: { heading: 'Hello' }, appliedSteps: ['2.0.0'] }],
    });
    expect(capturedConfig).toMatchObject({ globalOutbound: null, env: {} });

    // Non-200 isolate response translates into per-item error results
    const errorStatusLoader: IWorkerLoader = {
      get: () => ({
        getEntrypoint: () => ({
          fetch: vi.fn(() => Promise.resolve(new Response('boom', { status: 500 }))),
        }),
      }),
    };
    const errRes = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', {
        method: 'POST',
        body: JSON.stringify({
          migrationsCode: 'export const migrations = {};',
          items: [{ id: 'n2', fromVersion: '1.0.0', toVersion: '2.0.0', settings: {} }],
        }),
      }),
      errorStatusLoader,
    );
    expect(errRes.status).toBe(200);
    const errJson = await errRes.json() as { results: { ok: boolean; failedStep: string }[] };
    expect(errJson.results[0]).toMatchObject({ ok: false, failedStep: 'isolate' });

    // Thrown loader error surfaces cleanly as 500 without leaking raw message
    const throwingLoader: IWorkerLoader = {
      get: () => {
        throw new Error('sensitive internal stack secret');
      },
    };
    const crashRes = await handleSettingsMigrationRequest(
      new Request('https://site.invalid/__mosetta__/content/migrate', {
        method: 'POST',
        body: JSON.stringify({
          migrationsCode: 'export const migrations = {};',
          items: [],
        }),
      }),
      throwingLoader,
    );
    expect(crashRes.status).toBe(500);
    expect(await crashRes.json()).toEqual({ ok: false, error: { code: 'MIGRATION_FAILED' } });
  });

  it('requires content.edit on common scope in tryHostEditorDoor for /__mosetta__/content/migrate', async () => {
    const loaderSpy = vi.fn(() => ({
      getEntrypoint: () => ({
        fetch: vi.fn(() => Promise.resolve(Response.json({ ok: true, results: [] }))),
      }),
    }));
    const makeConfig = (may: readonly { projectId: string; permission: string; scopeId: string }[]): IHostConfig => ({
      projectId: 'proj-1',
      scopeIds: ['common', 'blog'],
      providers: [],
      publicOrigin: 'https://site.invalid',
      sessionSecret: 'secret',
      people: new Map([['u1', may]]),
      editPages: ['/workbench'],
      loader: { get: loaderSpy },
      identity: {
        caller: () => Promise.resolve({
          person: { id: 'u1', via: 'oidc', login: 'viewer' },
          proof: { issuedAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 3600, kind: 'session', sessionId: 's1', tokenId: 't1', via: [] },
          current: { may, scopeIds: ['common', 'blog'], revision: 1, checkedAtMs: Date.now(), expiresAtMs: Date.now() + 60_000, operations: [] },
        }),
        authorize: () => Promise.resolve(null),
      } as unknown as NonNullable<IHostConfig['identity']>,
    });

    const body = JSON.stringify({ migrationsCode: 'export const migrations = {};', items: [] });
    const req = () => new Request('https://site.invalid/__mosetta__/content/migrate', {
      method: 'POST',
      headers: { origin: 'https://site.invalid', 'content-type': 'application/json' },
      body,
    });

    // Read-only member on common -> 403 FORBIDDEN, loader never invoked
    const readOnlyRes = await tryHostEditorDoor(SETTINGS_MIGRATE_PATH, req(), {
      config: makeConfig([{ projectId: 'proj-1', permission: 'content.read', scopeId: 'common' }]),
      extension: null,
      keepAlive: (p) => p,
    });
    expect(readOnlyRes?.status).toBe(403);
    expect(loaderSpy).not.toHaveBeenCalled();

    // Narrow-scope editor (blog only, no common content.edit) -> 403 FORBIDDEN
    const narrowEditRes = await tryHostEditorDoor(SETTINGS_MIGRATE_PATH, req(), {
      config: makeConfig([{ projectId: 'proj-1', permission: 'content.edit', scopeId: 'blog' }]),
      extension: null,
      keepAlive: (p) => p,
    });
    expect(narrowEditRes?.status).toBe(403);
    expect(loaderSpy).not.toHaveBeenCalled();

    // Editor with content.edit on common -> 200 OK
    const editorRes = await tryHostEditorDoor(SETTINGS_MIGRATE_PATH, req(), {
      config: makeConfig([{ projectId: 'proj-1', permission: 'content.edit', scopeId: 'common' }]),
      extension: null,
      keepAlive: (p) => p,
    });
    expect(editorRes?.status).toBe(200);
    expect(loaderSpy).toHaveBeenCalledTimes(1);
  });

  it('executes upgradeBatchRecord, List, Get, and MarkRolledBack commands against SQL', async () => {
    expect(UPGRADE_BATCH_ACTIONS.has('upgradeBatchRecord')).toBe(true);
    const raw = migrated();
    const db = d1Like(raw);
    const registry = new SqlRegistry(db);
    const owner = await registry.signIn({ issuer: 'https://oidc.example', subject: 'sub-u', login: 'u' });
    await registry.setProjectLimit(owner, 5);
    const created = await registry.create({ subdomain: 'upg-proj', owner });
    if (!created.ok) throw new Error('project failed');
    const projectId = created.project.id;

    // Invalid inputs rejected
    await expect(executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchRecord',
      input: { batchId: '' },
      actorSub: owner.id,
    })).rejects.toThrow();

    await expect(executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchRecord',
      input: { batchId: 'b-bad', palette: '@a/b', toVersion: '2.0.0', mode: 'draft', entries: [{ kind: 'invalid' }] },
      actorSub: owner.id,
    })).rejects.toThrow();

    await expect(executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchGet',
      input: {},
      actorSub: owner.id,
    })).rejects.toThrow();

    await expect(executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchMarkRolledBack',
      input: {},
      actorSub: owner.id,
    })).rejects.toThrow();

    // Record batch
    const recorded = await executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchRecord',
      input: {
        batchId: 'upg-1',
        palette: '@acme/kit',
        toVersion: '2.0.0',
        mode: 'publish',
        createdAtMs: 1700000000000,
        entries: [
          { kind: 'pages', name: 'home', prevLiveRev: 1, newLiveRev: 2, draftId: null, status: 'applied', light: 'green', nodeCount: 2 },
          { kind: 'prefabs', name: 'nav', prevLiveRev: 1, newLiveRev: null, draftId: null, status: 'failed', light: 'red', nodeCount: 1, error: 'blocked' },
        ],
      },
      actorSub: owner.id,
    }) as { ok: boolean; batch: { summary: { applied: number; failed: number } } };
    expect(recorded.ok).toBe(true);
    expect(recorded.batch.summary).toEqual({ applied: 1, skipped: 0, failed: 1 });

    // List with palette & limit
    const listed = await executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchList',
      input: { palette: '@acme/kit', limit: 10 },
      actorSub: owner.id,
    }) as { ok: boolean; batches: unknown[] };
    expect(listed.batches).toHaveLength(1);

    // Get existing & missing
    const found = await executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchGet',
      input: { batchId: 'upg-1' },
      actorSub: owner.id,
    }) as { ok: boolean; batch: { batchId: string } };
    expect(found.ok).toBe(true);
    expect(found.batch.batchId).toBe('upg-1');

    const missing = await executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchGet',
      input: { batchId: 'does-not-exist' },
      actorSub: owner.id,
    }) as { ok: boolean; code: string };
    expect(missing).toEqual({ ok: false, code: 'NOT_FOUND' });

    // Mark rolled back
    const rolled = await executeUpgradeBatchCommand({
      database: db,
      projectId,
      action: 'upgradeBatchMarkRolledBack',
      input: { batchId: 'upg-1', atMs: 1700000005000 },
      actorSub: owner.id,
    }) as { ok: boolean; updated: boolean; rolledBackAtMs: number };
    expect(rolled).toEqual({ ok: true, updated: true, rolledBackAtMs: 1700000005000 });
  });

  it('enforces scope and publish permissions in handleAuthorizedUpgradeBatchCommand and maps duplicate batchId to 409 CONFLICT', async () => {
    const f = await authorityFixture(10_000, false);
    const now = new Date().toISOString();
    // Create two extra scopes: blog and secret, plus an entity in secret scope.
    f.db.prepare('INSERT INTO project_scopes(project_id, id, title, title_key, description, revision, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)').run(f.projectId, 'blog', 'Blog', 'blog', '', now);
    f.db.prepare('INSERT INTO project_scopes(project_id, id, title, title_key, description, revision, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)').run(f.projectId, 'secret', 'Secret', 'secret', '', now);
    f.db.prepare('INSERT INTO resource_ownership(project_id, resource_id, incarnation, access_version, kind, lookup_key, scope_id, state) VALUES (?, ?, ?, 1, ?, ?, ?, ?)').run(
      f.projectId, 'res-secret', 'inc-secret', 'pages', 'pages/secretAdmin', 'secret', 'live',
    );
    f.db.prepare('INSERT INTO resource_ownership(project_id, resource_id, incarnation, access_version, kind, lookup_key, scope_id, state) VALUES (?, ?, ?, 1, ?, ?, ?, ?)').run(
      f.projectId, 'res-home', 'inc-home', 'pages', 'pages/home', 'common', 'live',
    );

    const runtimeConfig = {
      database: f.sql,
      ttlMs: 10_000,
      verifier: f.verifier,
      providers: () => f.providers,
      permissions: f.permissions,
    };

    const controller = new RootContentController(
      f.projectId,
      () => Promise.reject(new Error('not used')),
      {
        upgradeBatches: (projectId, originalPass, command) => handleAuthorizedUpgradeBatchCommand(runtimeConfig, {
          projectId,
          actualProjectId: f.projectId,
          originalPass,
          command,
        }),
      },
    );

    const postCmd = (token: string, action: string, input: Record<string, unknown>) => controller.handle(
      new Request('https://site.invalid/__mosetta__/content/commands', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action, input }),
      }),
    );

    const sessionMgr = new IdentitySessionManager(f.policy, f.keys, f.sessions);
    const blogReader = await sessionMgr.open({
      personId: f.person.id,
      kind: 'program',
      label: 'blog-reader',
      grant: { id: crypto.randomUUID(), ceiling: [{ projectId: f.projectId, permission: 'content.read', scopeId: 'blog' }] },
    });
    const blogEditor = await sessionMgr.open({
      personId: f.person.id,
      kind: 'program',
      label: 'blog-editor',
      grant: { id: crypto.randomUUID(), ceiling: [{ projectId: f.projectId, permission: 'content.edit', scopeId: 'blog' }] },
    });
    const commonEditorOnly = await sessionMgr.open({
      personId: f.person.id,
      kind: 'program',
      label: 'common-editor',
      grant: {
        id: crypto.randomUUID(),
        ceiling: [
          { projectId: f.projectId, permission: 'content.read', scopeId: 'common' },
          { projectId: f.projectId, permission: 'content.edit', scopeId: 'common' },
        ],
      },
    });

    // 1. Owner records a publish batch touching a page in the secret scope.
    const ownerBatch = {
      batchId: 'admin-batch-1',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'publish',
      entries: [
        { kind: 'pages', name: 'secretAdmin', prevLiveRev: 1, newLiveRev: 2, draftId: null, status: 'applied', light: 'green', nodeCount: 1 },
      ],
    };
    expect((await postCmd(f.tokens.accessToken, 'upgradeBatchRecord', ownerBatch)).status).toBe(200);

    // 2. Duplicate batchId returns 409 CONFLICT (never 503).
    const dupRes = await postCmd(f.tokens.accessToken, 'upgradeBatchRecord', ownerBatch);
    expect(dupRes.status).toBe(409);
    expect(await dupRes.json()).toEqual({ error: { code: 'CONFLICT' } });

    // 3. Narrow-scope reader (blog only) cannot list or get project batches.
    expect((await postCmd(blogReader.accessToken, 'upgradeBatchList', {})).status).toBe(403);
    expect((await postCmd(blogReader.accessToken, 'upgradeBatchGet', { batchId: 'admin-batch-1' })).status).toBe(403);

    // 4. Common-only reader/editor cannot read a batch containing secret-scope entries.
    expect((await postCmd(commonEditorOnly.accessToken, 'upgradeBatchGet', { batchId: 'admin-batch-1' })).status).toBe(403);
    const commonListRes = await postCmd(commonEditorOnly.accessToken, 'upgradeBatchList', {});
    expect(commonListRes.status).toBe(200);
    expect(await commonListRes.json()).toEqual({ ok: true, batches: [] });

    // 5. Narrow-scope editor (blog only) cannot record publish/draft batches or mark admin batch rolled back.
    expect((await postCmd(blogEditor.accessToken, 'upgradeBatchRecord', { ...ownerBatch, batchId: 'evil-pub' })).status).toBe(403);
    expect((await postCmd(blogEditor.accessToken, 'upgradeBatchMarkRolledBack', { batchId: 'admin-batch-1' })).status).toBe(403);

    // 6. Common editor without content.publish cannot record mode:'publish' or mark a publish batch rolled back.
    expect((await postCmd(commonEditorOnly.accessToken, 'upgradeBatchRecord', {
      batchId: 'common-pub-attempt',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'publish',
      entries: [{ kind: 'pages', name: 'home', prevLiveRev: 1, newLiveRev: 2, draftId: null, status: 'applied', light: 'green', nodeCount: 1 }],
    })).status).toBe(403);
    expect((await postCmd(commonEditorOnly.accessToken, 'upgradeBatchMarkRolledBack', { batchId: 'admin-batch-1' })).status).toBe(403);

    // 7. Common editor CAN record and roll back a draft batch in common scope.
    expect((await postCmd(commonEditorOnly.accessToken, 'upgradeBatchRecord', {
      batchId: 'common-draft-1',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'draft',
      entries: [{ kind: 'pages', name: 'home', prevLiveRev: 1, newLiveRev: null, draftId: 'd-1', status: 'applied', light: 'green', nodeCount: 1 }],
    })).status).toBe(200);
    expect((await postCmd(commonEditorOnly.accessToken, 'upgradeBatchMarkRolledBack', { batchId: 'common-draft-1' })).status).toBe(200);

    // 8. Oversized entries array (> 500) is rejected with 400 INVALID_REQUEST.
    const hugeEntries = Array.from({ length: 501 }, (_, i) => ({
      kind: 'pages', name: `p${i}`, prevLiveRev: 1, newLiveRev: null, draftId: null, status: 'skipped', light: 'green', nodeCount: 0,
    }));
    expect((await postCmd(f.tokens.accessToken, 'upgradeBatchRecord', {
      batchId: 'too-many-entries', palette: '@acme/kit', toVersion: '2.0.0', mode: 'draft', entries: hugeEntries,
    })).status).toBe(400);
  });
});
