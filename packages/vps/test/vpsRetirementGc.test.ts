import { expect, it } from 'vitest';
import { NodeSqliteDatabase } from '@mosetta/sqlite-http/node';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import { createVpsMainHandler } from '../src/vpsMainWorker';
import { hostOnlyLoader } from './hostOnlyLoader';

function historicalRegistry() {
  const db = new NodeSqliteDatabase();
  // Restore a historical receipt alongside baseline data, before installing all the triggers.
  const [baseline, ...rest] = REGISTRY_MIGRATIONS;
  const seed = `INSERT INTO users (id, via, login, created_at) VALUES ('owner','test','owner','2025-01-01');
    INSERT INTO projects (id,subdomain,status,mode,storage_prefix,created_at,namespace,ready)
      VALUES ('p-42','old-site','deleting','shared','projects/p-42/','2025-01-01','old-site',1);
    INSERT INTO project_retirements VALUES
      ('p-42','receipt','nonce','owner','key','{}','{}','digest','{}','old-site','old-site',1);`;
  db.raw.exec(baseline.sql.replace('CREATE TRIGGER', seed + '\nCREATE TRIGGER'));
  for (const migration of rest) db.raw.exec(migration.sql);
  return db;
}

it('routes operator GC through the VPS platform, publishing API and sqld after a partial purge', async () => {
  const db = historicalRegistry();
  const secret = 'fixture'.repeat(6);
  const keys = new Set([
    'mosetta-projects/projects/p-42/manifest.json',
    'mosetta-cdn/projects/p-42/image.png',
    'mosetta-code/projects/old-site/index.json',
    'mosetta-code-private/projects/old-site/sources/head.json',
    'mosetta-code/projects/old-site-2/index.json',
  ]);
  const namespaces = new Set(['internal-p-42', 'app-p-42', 'app-p-420']);
  let fail = true;
  const handler = createVpsMainHandler({
    PLATFORM_DOMAIN: 'example.test', PROJECTS_DOMAIN: 'apps.example.test', CABINET_PROJECT: 'cabinet',
    IDENTITY_INTERNAL_SECRET: secret, PREVIEW_SIGNING_KEY: secret, S3_INTERNAL_ENDPOINT: 'http://garage:3900',
    S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: secret, SQLD_URL: 'http://sqld:8080', SQLD_ADMIN_URL: 'http://sqld:8081',
    S3_MUTABLE_OBJECTS_SQL: '1',
  }, {
    loader: hostOnlyLoader(),
    registryDb: db,
    fetchImpl: (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.host === 'sqld:8081' && req.method === 'DELETE') {
        expect(url.pathname).toMatch(/^\/v1\/namespaces\/(app|internal)-p-42$/);
        const name = url.pathname.split('/').pop()!;
        if (fail && name === 'app-p-42') return Promise.resolve(new Response(null, { status: 503 }));
        return Promise.resolve(new Response(null, { status: namespaces.delete(name) ? 204 : 404 }));
      }
      expect(url.host).toBe('garage:3900');
      const path = url.pathname.slice(1);
      if (req.method === 'DELETE') return Promise.resolve(new Response(null, { status: keys.delete(path) ? 204 : 404 }));
      expect(url.searchParams.get('list-type')).toBe('2');
      const target = path + url.searchParams.get('prefix');
      const contents = [...keys].filter((key) => key.startsWith(target)).map((key) => ({ key: key.slice(path.length), size: 1 }));
      return Promise.resolve(Response.json({ contents }));
    },
  });
  async function gc(apply: boolean) {
    const response = await handler(new Request('https://apps.example.test/internal/platform/operator/gc', {
      method: 'POST', headers: { 'x-mosetta-internal-secret': secret },
      body: JSON.stringify({ project: 'old-site', referenceProjects: [], nowMs: Date.now(), apply }),
    }));
    expect(response.status).toBe(200);
    const result = await response.json() as { summary: { retirements: unknown } };
    return result.summary.retirements;
  }
  try {
    expect(await gc(false)).toMatchObject({ planned: 1, completed: 0 });
    expect(keys.size).toBe(5);
    expect(namespaces.size).toBe(3);
    expect(await gc(true)).toMatchObject({ failed: ['old-site'], completed: 0 });
    expect([...keys]).toEqual(['mosetta-code/projects/old-site-2/index.json']);
    expect([...namespaces]).toEqual(['app-p-42', 'app-p-420']);
    expect(db.raw.prepare('SELECT status FROM projects').get()).toEqual({ status: 'deleting' });
    fail = false;
    expect(await gc(true)).toMatchObject({ failed: [], completed: 1 });
    expect([...namespaces]).toEqual(['app-p-420']);
    expect(db.raw.prepare('SELECT status FROM projects').get()).toEqual({ status: 'deleted' });
    expect(await gc(true)).toMatchObject({ planned: 0 });
  } finally {
    handler.dispose();
    db.close();
  }
});
