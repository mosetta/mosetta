import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqlMutableObjects } from '@mosetta/sqlite-http/mutableObjects';
import { NodeSqliteDatabase } from '@mosetta/sqlite-http/node';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import { GcStoreClient, runOperatorGc } from '@mosetta/host-platform';
import type { IStoreConnector } from '@mosetta/stores';
import { ReleaseBindingInventory, initializeBindingClock } from '../src/releaseBindingInventory';

const endpoint = 'https://storage.example/';
const cfg = {
  codeBucket: 'code', codePrivateBucket: 'private', s3Credentials: { accessKeyId: 'test', secretAccessKey: 'fixture' },
  s3InternalEndpoint: endpoint, s3ProviderEndpoint: endpoint, s3PublicEndpoint: '',
};
function provider(prefix = 'projects/site/'): IStoreConnector {
  return {
    name: 'private', store: 'private-code', intent: 'read-write',
    connector: { transport: 's3', bucket: 'private', prefix, endpoint, credentials: cfg.s3Credentials },
  };
}

const key = (n: number) => `releases/bindings/pkg@1.2.${n}/manifest.json`;
const cleanup: NodeSqliteDatabase[] = [];
afterEach(() => {
  for (const db of cleanup.splice(0)) db.close();
});

function fixture() {
  const db = new NodeSqliteDatabase();
  cleanup.push(db);
  const clock = { ms: 1_800_000_000_000 };
  db.raw.function('julianday', (_now) => 2440587.5 + clock.ms / 86400000);
  const objects = new SqlMutableObjects(db);
  const write = (n: number) => objects.write('private', 'projects/site/' + key(n), {
    body: new TextEncoder().encode('test'), contentType: null, cacheControl: null, ifMatch: null, ifNoneMatch: null,
  }, () => Promise.resolve(new Response(null, { status: 404 })));
  return { db, write, clock };
}

describe('primary release inventory', () => {
  it('backfills legacy ages once, then tracks writes even when Garage omits the objects', async () => {
    const { db, write, clock } = fixture();
    await write(0);
    await initializeBindingClock(db);
    const start = clock.ms;
    clock.ms += 172800000;
    await initializeBindingClock(db);
    await write(1);
    const inventory = await ReleaseBindingInventory.read(db, cfg);
    const client = new GcStoreClient(provider(), () => Promise.resolve(new Response('<ListBucketResult/>')), inventory);
    const list = await client.list();
    expect(list.map(obj => obj.key).sort()).toEqual([key(0), key(1)]);
    expect(Math.abs(list.find(o => o.key === key(0))!.lastModifiedMs! - start)).toBeLessThan(2);
    expect(Math.abs(list.find(o => o.key === key(1))!.lastModifiedMs! - clock.ms)).toBeLessThan(2);
    expect(inventory.merge(provider('projects/other/'), [])).toEqual([]);
    await client.delete(key(0));
    await inventory.flush();
    const next = await ReleaseBindingInventory.read(db, cfg);
    expect(next.merge(provider(), [{ key: key(0), size: 12 }]).map(obj => obj.key)).toEqual([key(1)]);
  });

  it('runs operator gc over a SQL-only reservation, retaining its first 24 hours', async () => {
    const { db, write, clock } = fixture();
    for (const migration of REGISTRY_MIGRATIONS) db.raw.exec(migration.sql);
    db.raw.prepare(`INSERT INTO projects (id,subdomain,status,mode,storage_prefix,created_at,namespace,ready)
      VALUES ('site','site','active','shared','projects/site/',?,'site',1)`).run(new Date().toISOString());
    await write(0);
    await initializeBindingClock(db);
    const pub: IStoreConnector = {
      name: 'public', store: 'public-code', intent: 'read-write',
      connector: { transport: 's3', bucket: 'code', prefix: 'projects/site/', endpoint, credentials: cfg.s3Credentials },
    };
    const options = {
      database: db,
      providers: () => [pub, provider()],
      contentFetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        expect(request.method).toBe('GET');
        return Promise.resolve(request.url.includes('list-type=2')
          ? new Response('<ListBucketResult/>') : new Response(null, { status: 404 }));
      },
      bindingInventory: () => ReleaseBindingInventory.read(db, cfg),
    };
    expect((await runOperatorGc({ ...options, nowMs: clock.ms })).summary.incompleteBindings).toBe(0);
    const nowMs = clock.ms + 86401000;
    const before = db.raw.prepare('SELECT total_changes() AS n').get();
    const dry = await runOperatorGc({ ...options, nowMs });
    expect(dry.summary.incompleteBindings).toBe(1);
    expect(db.raw.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    const result = await runOperatorGc({ ...options, nowMs, apply: true });
    expect(result.summary.deletedObjects).toBe(1);
    expect((await runOperatorGc({ ...options, nowMs, apply: true })).summary.deletedObjects).toBe(0);
  });

  it.each([1, 35])('uses one inventory read and one tombstone statement for %i bindings', async (count) => {
    const { db, write } = fixture();
    await write(0);
    await initializeBindingClock(db);
    for (let i = 1; i < count; i++) await write(i);
    const prepare = vi.spyOn(db, 'prepare');
    const inventory = await ReleaseBindingInventory.read(db, cfg);
    for (const obj of inventory.merge(provider(), [])) expect(inventory.deferDelete(provider(), obj.key)).toBe(true);
    await inventory.flush();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect((await ReleaseBindingInventory.read(db, cfg)).merge(provider(), [])).toEqual([]);
  });

  it('rejects the whole batch when a claim was recreated with identical bytes', async () => {
    const { db, write } = fixture();
    await write(0);
    await initializeBindingClock(db);
    await write(1);
    const inventory = await ReleaseBindingInventory.read(db, cfg);
    for (const n of [0, 1]) expect(inventory.deferDelete(provider(), key(n))).toBe(true);
    await write(1);
    await expect(inventory.flush()).rejects.toThrow(/changed/);
    expect((await ReleaseBindingInventory.read(db, cfg)).merge(provider(), [])).toHaveLength(2);
  });
});
