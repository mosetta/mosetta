import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { NodeSqliteDatabaseRpc } from '../../sqlite-http/src/nodeSqliteDatabase.ts';
import { NodeProjectDatabaseRegistry } from '../../dev-runtime/src/nodeProjectDatabaseRegistry.ts';
import { REGISTRY_MIGRATIONS, SqlRegistry, SqlProjectRetirements } from '../../tenancy/src/tenancy.ts';
import { purgeRetiredCode, purgeRetiredProject, schedulePurge } from '../../host-platform/src/gc/projectPurge.ts';
import { runOperatorGc } from '../../host-platform/src/gc/gcRunner.ts';
import { projectId, retirementIntent, seed } from './helpers/retirementFixture.mjs';

it.each(['storage', 'database', 'none'])('drains project stores and SQLite files (injected failure: %s)', async (failure) => {
  const dir = mkdtempSync(join(tmpdir(), 'project-purge-'));
  const rpc = new NodeSqliteDatabaseRpc();
  const files = new NodeProjectDatabaseRegistry(dir);
  const database = rpc.sqlDatabase;
  const registry = new SqlRegistry(database);
  const repository = new SqlProjectRetirements(database);
  try {
    await rpc.migrate(REGISTRY_MIGRATIONS);
    const now = Date.now();
    await seed(rpc, now);
    for (const db of [files.app(projectId), files.internal(projectId), files.app('unrelated')]) {
      await db.query('CREATE TABLE notes(body TEXT)', []);
      await db.query('INSERT INTO notes VALUES (?)', ['private']);
    }
    const prefix = 'projects/' + projectId + '/';
    const neighbour = 'content/projects/' + projectId + '-other/blob';
    const keys = new Set([neighbour, 'content/' + prefix + 'blobs/doc', 'content/' + prefix + '__mosetta_media__/saved/file',
      'media/' + prefix + 'public.jpg', 'private-code/' + prefix + 'index.json', 'public-code/' + prefix + 'module.js']);
    const connector = (store) => ({ store, name: store, intent: 'read-write', connector: { transport: 's3', endpoint: 'https://storage.invalid/', bucket: store, prefix } });
    const providers = () => ['content', 'media'].map(connector);
    let broken = failure;
    const storeFetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const path = url.pathname.slice(1);
      if (request.method === 'DELETE') {
        if (broken === 'storage' && path.startsWith('media/')) return new Response(null, { status: 503 });
        return new Response(null, { status: keys.delete(path) ? 204 : 404 });
      }
      const objects = [...keys].filter((key) => key.startsWith(path + url.searchParams.get('prefix')));
      return Response.json({ contents: objects.slice(0, 1).map((key) => ({ key: key.slice(path.length) })), next: objects.length > 1 ? 'more' : null });
    };
    const cabinetProjectId = 'cabinet';
    let background;
    const projectPurge = {
      waitUntil: (work) => { background = work; },
      storeFetch,
      purgeCode: (id) => purgeRetiredCode({ database, cabinetProjectId, storeFetch,
        retiredCodeStores: () => ['private-code', 'public-code'].map(connector) }, id),
      destroyProjectDatabases: async (id) => {
        if (broken === 'database') throw new Error('injected failure');
        await files.destroyProjectDatabases(id);
      },
    };
    const options = { database, cabinetProjectId, providers, projectPurge, projectSubdomain: projectId, contentFetch: storeFetch };
    await purgeRetiredProject(options, projectId);
    expect(keys.size).toBe(6);
    const deployment = rpc.raw.prepare("SELECT revision FROM root_source_deployments WHERE deployment_id='fixture-deployment'").get();
    const receipt = await repository.retire(retirementIntent(now, deployment.revision));
    expect(receipt.ok).toBe(true);
    for (const protection of [{ cabinetProjectId: projectId }, { templateSubdomain: projectId }]) {
      await expect(purgeRetiredProject({ ...options, ...protection }, projectId)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }
    const unsafe = () => providers().map((p) => ({ ...p, connector: { ...p.connector, prefix: 'projects/' } }));
    await expect(purgeRetiredProject({ ...options, providers: unsafe }, projectId)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(keys.size).toBe(6);
    schedulePurge(options, projectId);
    expect(background).toBeInstanceOf(Promise);
    await background;
    if (failure !== 'none') {
      expect((await registry.byId(projectId)).status).toBe('deleting');
      expect(keys.size).toBe(failure === 'storage' ? 4 : 1);
      const before = [...keys];
      const dry = await runOperatorGc(options);
      expect(dry.summary.retirements).toEqual({ planned: 1, completed: 0, failed: [], projects: [projectId] });
      expect([...keys]).toEqual(before);
      expect((await runOperatorGc({ ...options, apply: true })).summary.retirements.failed).toEqual([projectId]);
      broken = 'none';
      expect((await runOperatorGc({ ...options, apply: true })).summary.retirements.completed).toBe(1);
    }
    await purgeRetiredProject(options, projectId);
    expect((await runOperatorGc({ ...options, apply: true })).summary.retirements.planned).toBe(0);
    expect([...keys]).toEqual([neighbour]);
    expect(readdirSync(dir).every((file) => file.startsWith('app-unrelated.sqlite'))).toBe(true);
    expect((await files.app('unrelated').query('SELECT body FROM notes', [])).rows).toEqual([['private']]);
    expect(await registry.byId(projectId)).toMatchObject({ status: 'deleted', retired: true });
    expect(await registry.create({ subdomain: projectId, owner: { id: 'owner' }, newcomerLimit: 5 })).toMatchObject({ code: 'SUBDOMAIN_TAKEN' });
    for (const status of ['active', 'deleting']) expect(() => rpc.raw.prepare('UPDATE projects SET status=? WHERE id=?').run(status, projectId)).toThrow(/restored/);
    expect(() => rpc.raw.exec('DELETE FROM project_retirements')).toThrow(/retained/);
    expect(() => rpc.raw.exec('UPDATE project_retirements SET retired_at_ms=0')).toThrow(/immutable/);
  } finally {
    files.close();
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
