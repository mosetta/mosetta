import type { IWorkerLoader } from '@mosetta/server/types';
import { SqlRegistry } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import {
  SETTINGS_MIGRATE_PATH,
  handleSettingsMigrationRequest,
} from '../src/authorities/content/migrationIsolateRunner';
import {
  UPGRADE_BATCH_ACTIONS,
  executeUpgradeBatchCommand,
} from '../src/authorities/content/upgradeBatchCommands';

describe('migrationIsolateRunner & upgradeBatchCommands (PM-0003)', () => {
  it('validates requests and invokes IWorkerLoader with globalOutbound: null and empty env', async () => {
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

    // Thrown loader error surfaces cleanly as 500
    const throwingLoader: IWorkerLoader = {
      get: () => {
        throw new Error('loader crashed');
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
});
