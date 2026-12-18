import { describe, expect, it, vi } from 'vitest';
import { NodeSqliteDatabase } from '@mosetta/sqlite-http/node';
import { CodePointerOutbox } from '../src/codePointerOutbox';
import { VpsDatabaseRegistry } from '../src/vpsDatabaseRegistry';
import { resolveVpsConfig } from '../src/vpsEnvConfig';
import { VpsInternalLoopback } from '../src/vpsInternalLoopback';
import { VpsMutableObjects } from '../src/vpsMutableObjects';

describe('VPS retirement', () => {
  it('retries the pair of namespaces without provisioning missing databases', async () => {
    const config = resolveVpsConfig({
      SQLD_URL: 'http://sqld:8080', SQLD_ADMIN_URL: 'http://sqld:8081/', SQLD_ADMIN_AUTH_TOKEN: 'fixture',
    });
    const calls: string[] = [];
    const statuses = [200, 503, 404, 200];
    const registry = new VpsDatabaseRegistry({
      config, runtime: {}, mediaProfile: null, now: Date.now,
      baseFetch: (input, init) => {
        const request = new Request(input, init);
        expect(request.headers.get('authorization')).toBe('Bearer fixture');
        calls.push(request.method + ' ' + request.url);
        return Promise.resolve(new Response(null, { status: statuses.shift() }));
      },
    });
    await expect(registry.destroyProjectDatabases('Bad_Id')).rejects.toThrow(/canonical/);
    await expect(registry.destroyProjectDatabases('site-a')).rejects.toMatchObject({ status: 503 });
    await registry.destroyProjectDatabases('site-a');
    const pair = ['internal', 'app'].map((name) => 'DELETE http://sqld:8081/v1/namespaces/' + name + '-site-a');
    expect(calls).toEqual([...pair, ...pair]);
  });

  it('refuses to complete without the sqld admin connection', async () => {
    const config = resolveVpsConfig({ SQLD_URL: 'http://sqld:8080' });
    const baseFetch = vi.fn();
    const registry = new VpsDatabaseRegistry({ config, runtime: {}, mediaProfile: null, now: Date.now, baseFetch });
    await expect(registry.destroyProjectDatabases('site-a')).rejects.toThrow(/adminUrl/);
    expect(baseFetch).not.toHaveBeenCalled();
  });

  it('removes SQL-only manifest, bindings and projection rows without touching a neighbouring project', async () => {
    const config = resolveVpsConfig({
      VPS_SUPERVISOR_TOKEN: 'fixture', S3_INTERNAL_ENDPOINT: 'http://127.0.0.1:9003',
      S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: 'test',
    });
    const db = new NodeSqliteDatabase();
    try {
      const storage = new VpsMutableObjects(config, db, { fetch: vi.fn(), now: Date.now });
      await storage.ready();
      const outbox = new CodePointerOutbox({
        db, buckets: [config.codeBucket, config.codePrivateBucket], write: vi.fn(), onError: vi.fn(),
      });
      await outbox.ready();
      db.raw.exec(`CREATE TABLE projects(id TEXT, subdomain TEXT, mode TEXT, status TEXT, storage_prefix TEXT);
        CREATE TABLE project_retirements(project_id TEXT, subdomain TEXT);
        INSERT INTO projects VALUES ('a','site','shared','deleting','projects/a/'), ('ab','site2','shared','active','projects/ab/');
        INSERT INTO project_retirements VALUES ('a','site')`);
      const put = db.raw.prepare('INSERT INTO vps_mutable_objects(bucket,object_key,body) VALUES (?,?,x\'01\')');
      for (const [site, id] of [['site', 'a'], ['site2', 'ab']]) {
        put.run(config.codeBucket, 'projects/' + site + '/index.json');
        put.run(config.codePrivateBucket, 'projects/' + site + '/releases/bindings/module');
        put.run(config.projectsBucket, 'projects/' + id + '/manifest.json');
      }
      const baseFetch = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 204 })));
      const loopback = new VpsInternalLoopback({ config, baseFetch, now: Date.now, devIdp: null, mutableObjects: storage });
      const erase = async () => {
        const url = config.s3ProviderEndpoint + '/' + config.codeBucket + '/projects/site/index.json';
        await loopback.rawStoreFetch(url, { method: 'DELETE' });
      };
      await expect(storage.purgeRetiredProject('ab', erase)).rejects.toThrow(/retired project/);
      db.raw.exec('UPDATE vps_code_outbox SET lease_id=\'in-flight\', next_attempt_ms=9999999999999');
      await expect(storage.purgeRetiredProject('a', erase)).rejects.toThrow(/in flight/);
      expect(baseFetch).not.toHaveBeenCalled();
      db.raw.exec('UPDATE vps_code_outbox SET lease_id=NULL');
      await storage.purgeRetiredProject('a', erase);
      await storage.purgeRetiredProject('a', erase);
      expect(baseFetch).toHaveBeenCalledTimes(2);
      expect(baseFetch.mock.calls[0][0]).toMatchObject({
        method: 'DELETE', url: config.s3InternalEndpoint + '/' + config.codeBucket + '/projects/site/index.json',
      });
      const rows = (table: string) => db.raw.prepare('SELECT object_key FROM ' + table + ' ORDER BY object_key').all();
      const expected = [
        { object_key: 'projects/ab/manifest.json' },
        { object_key: 'projects/site2/index.json' },
        { object_key: 'projects/site2/releases/bindings/module' },
      ];
      expect(rows('vps_mutable_objects')).toEqual(expected);
      expect(rows('vps_code_outbox')).toEqual([expected[1]]);
      expect(rows('vps_binding_clock')).toEqual([expected[2]]);
    } finally {
      db.close();
    }
  });
});
