import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { d1Like } from '../../tenancy/test/sqlite';
import { legacyGaragePublicReader } from '../../vps/src/garagePublicReader.mjs';
import { prepareExistingRegistry, prepareStageData } from '../../vps/scripts/stagePreparation.mjs';

const env = { PLATFORM_INTERNAL_SECRET: 'stage-fixture'.repeat(4), S3_ACCESS_KEY_ID: 'fixture-service', GARAGE_ADMIN_TOKEN: 'fixture-admin' };
const publicBuckets = ['mosetta-code', 'mosetta-cdn'];

function existingFixture() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  raw.exec(REGISTRY_MIGRATIONS[0].sql);
  raw.exec('CREATE TABLE _mosetta_migrations(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  raw.prepare('INSERT INTO _mosetta_migrations VALUES(?,?)').run('0001_init', 'initial');
  return { raw, db: d1Like(raw) };
}

async function garageFixture() {
  const expected = await legacyGaragePublicReader(env.PLATFORM_INTERNAL_SECRET);
  let reader: { name: string; accessKeyId: string; secretAccessKey: string } | null = null;
  let creates = true;
  let alias = true;
  let imports = 0;
  let adminCalls = 0;
  const grants = new Map<string, { read: boolean; write: boolean; owner: boolean }>([
    ['unrelated-bucket', { read: true, write: true, owner: true }],
  ]);
  const reads: string[] = [];
  const request = (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    if (init.method === 'HEAD') {
      reads.push(url.pathname.slice(1));
      const key = new Headers(init.headers).get('authorization');
      expect(key).toContain('Credential=' + expected.accessKeyId + '/');
      const permitted = grants.get(url.pathname.slice(1))?.read === true;
      return Promise.resolve(new Response(null, { status: permitted ? 200 : 403 }));
    }
    adminCalls++;
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-admin');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    switch (url.pathname) {
      case '/v2/GetBucketInfo': return Promise.resolve(Response.json({ id: url.searchParams.get('globalAlias') }));
      case '/v2/GetKeyInfo': return Promise.resolve(reader ? Response.json({ name: reader.name }) : new Response(null, { status: 404 }));
      case '/v2/ImportKey':
        imports++;
        expect(body).toEqual({ ...expected, name: 'mosetta-public-read' });
        reader = body;
        break;
      case '/v2/UpdateKey':
        creates = !body.deny.createBucket;
        return Promise.resolve(Response.json({ buckets: [...grants.keys()].map((id) => ({ id, localAliases: alias && id === 'unrelated-bucket' ? ['old'] : [] })) }));
      case '/v2/DenyBucketKey': {
        expect(body.accessKeyId).toBe(expected.accessKeyId);
        const old = grants.get(body.bucketId)!;
        grants.set(body.bucketId, { read: old.read && !body.permissions.read, write: old.write && !body.permissions.write, owner: old.owner && !body.permissions.owner });
        break;
      }
      case '/v2/RemoveBucketAlias':
        alias = false;
        break;
      case '/v2/AllowBucketKey':
        expect(body.accessKeyId).toBe(expected.accessKeyId);
        grants.set(body.bucketId, body.permissions);
        break;
      default: throw new Error('Unexpected Garage API call');
    }
    return Promise.resolve(Response.json({}));
  };
  return { request, grants, reads, info: () => ({ creates, alias, imports, adminCalls }) };
}

describe('stage data preparation', () => {
  it('updates only the existing registry, preserves operator keys and data, and checks the worker without writes', async () => {
    const { raw, db } = existingFixture();
    try {
      raw.prepare('INSERT INTO users(id,via,login,created_at) VALUES(?,?,?,?)').run('operator', 'test', 'original', 'initial');
      const garage = await garageFixture();
      const options = { database: () => db, fetch: garage.request };
      await prepareStageData('primary', env, options);
      await prepareStageData('primary', env, options);
      expect(garage.info()).toMatchObject({ creates: false, alias: false, imports: 1 });
      for (const name of publicBuckets) expect(garage.grants.get(name)).toEqual({ read: true, write: false, owner: false });
      expect(garage.grants.get('unrelated-bucket')).toEqual({ read: false, write: false, owner: false });
      expect(raw.prepare('SELECT login FROM users').all()).toEqual([{ login: 'original' }]);
      expect(raw.prepare('SELECT * FROM projects').all()).toEqual([]);
      expect(raw.prepare('SELECT name FROM _mosetta_migrations ORDER BY name').all().map((r) => r.name)).toEqual(REGISTRY_MIGRATIONS.map((r) => r.name));
      const before = garage.info();
      await prepareStageData('primary', { ...env, GARAGE_ADMIN_TOKEN: '', MOSETTA_STORAGE_BACKEND: 'filesystem' }, options);
      expect(garage.info()).toEqual(before);
      expect(garage.reads.slice(-4)).toEqual(['mosetta-code', 'mosetta-cdn', 'mosetta-projects', 'mosetta-code-private']);
      const states: string[] = [];
      await prepareStageData('worker', { ...env, GARAGE_ADMIN_TOKEN: '', SQLD_URL: 'http://local' }, {
        ...options, database: (url: string) => {
          states.push(url);
          return db;
        },
      });
      expect(garage.info()).toEqual(before);
      expect(states).toEqual(['http://sqld-primary:8088', 'http://local']);
      expect(garage.reads.slice(-4)).toEqual(['mosetta-code', 'mosetta-cdn', 'mosetta-projects', 'mosetta-code-private']);
      garage.reads.length = 0;
      await prepareStageData('worker', { ...env, MOSETTA_STAGE_EMBEDDED_WORKER: '1' }, {
        ...options, database: () => {
          throw new Error('Embedded SQL is private to the host');
        },
      });
      expect(garage.reads).toEqual(['mosetta-code', 'mosetta-cdn', 'mosetta-projects', 'mosetta-code-private']);
      expect(garage.info()).toEqual(before);
    } finally {
      raw.close();
    }
  });

  it('refuses an empty database and a read-only check on a stale replica without applying migrations', async () => {
    const empty = new DatabaseSync(':memory:');
    const existing = existingFixture();
    try {
      await expect(prepareExistingRegistry(d1Like(empty), true)).rejects.toThrow();
      expect(empty.prepare('SELECT name FROM sqlite_schema').all()).toEqual([]);
      await expect(prepareExistingRegistry(existing.db)).rejects.toThrow('outstanding');
      expect(existing.raw.prepare('SELECT name FROM _mosetta_migrations').all()).toEqual([{ name: '0001_init' }]);
    } finally {
      existing.raw.close();
      empty.close();
    }
  });
});
