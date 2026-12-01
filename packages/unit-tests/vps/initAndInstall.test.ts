import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  applyMigrations,
  bootstrapGarageHttp,
  splitSqlStatements,
  uploadPrebuiltSeeds,
} from '../../../deploy/vps/init/entrypoint.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const INSTALL_SH = path.join(REPO_ROOT, 'deploy', 'vps', 'install.sh');

describe('VPS init container & install.sh', () => {
  it('validates POSIX syntax of deploy/vps/install.sh with sh -n', () => {
    expect(() => execFileSync('sh', ['-n', INSTALL_SH], { stdio: 'pipe' })).not.toThrow();
  });

  it('splits SQL migrations while preserving CREATE TRIGGER BEGIN...CASE...END blocks', () => {
    const sql = [
      '-- comment',
      'CREATE TABLE t (id TEXT PRIMARY KEY);',
      'CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET id = NEW.id; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,\'err\') END; END;',
      'CREATE INDEX idx_t ON t(id);',
    ].join('\n');
    const stmts = splitSqlStatements(sql);
    expect(stmts).toHaveLength(3);
    expect(stmts[1]).toContain('CREATE TRIGGER tr');
    expect(stmts[1]).toContain('CASE WHEN');
    expect(stmts[1].endsWith('END')).toBe(true);
  });

  it('splits every real tenancy migration without breaking CREATE TRIGGER blocks', () => {
    const migDir = path.join(REPO_ROOT, 'packages', 'tenancy', 'migrations');
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    expect(files).toContain('0001_init.sql');
    let triggerCount = 0;
    for (const file of files) {
      const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
      const stmts = splitSqlStatements(sql);
      for (const stmt of stmts) {
        if (/^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(stmt)) {
          triggerCount += 1;
          const stripped = stmt.replace(/'(?:''|[^'])*'/g, '\'\'').replace(/--[^\n]*/g, '');
          const begins = (stripped.match(/\bBEGIN\b/gi) ?? []).length;
          const cases = (stripped.match(/\bCASE\b/gi) ?? []).length;
          const ends = (stripped.match(/\bEND\b/gi) ?? []).length;
          expect(begins + cases, `Unbalanced trigger in ${file}: ${stmt.slice(0, 120)}`).toBe(ends);
        }
      }
    }
    expect(triggerCount).toBeGreaterThan(20);
  });

  it('bootstraps Garage layout, key import, buckets, and public website access via Admin HTTP API', async () => {
    const calls: string[] = [];
    const createdBuckets = new Map<string, string>();
    let layoutVersion = 0;

    const fakeFetch: typeof fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url.pathname}${url.search}`);
      if (url.pathname === '/health') return Promise.resolve(new Response('ok', { status: 200 }));
      if (url.pathname === '/v2/GetClusterStatus') {
        return Promise.resolve(Response.json({ layoutVersion, nodes: [{ id: 'node-1' }] }));
      }
      if (url.pathname === '/v2/UpdateClusterLayout') return Promise.resolve(Response.json({ ok: true }));
      if (url.pathname === '/v2/ApplyClusterLayout') {
        layoutVersion = 1;
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.pathname === '/v2/GetKeyInfo') return Promise.resolve(new Response('not found', { status: 404 }));
      if (url.pathname === '/v2/ImportKey') return Promise.resolve(Response.json({ accessKeyId: 'GK1234' }));
      if (url.pathname === '/v2/GetBucketInfo') {
        const alias = url.searchParams.get('globalAlias') ?? '';
        const id = createdBuckets.get(alias);
        return id ? Promise.resolve(Response.json({ id })) : Promise.resolve(new Response('not found', { status: 404 }));
      }
      if (url.pathname === '/v2/CreateBucket') {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { globalAlias: string };
        const id = `bkt-${body.globalAlias}`;
        createdBuckets.set(body.globalAlias, id);
        return Promise.resolve(Response.json({ id }));
      }
      if (url.pathname === '/v2/AllowBucketKey' || url.pathname === '/v2/UpdateBucket') {
        return Promise.resolve(Response.json({ ok: true }));
      }
      return Promise.resolve(new Response('unexpected', { status: 500 }));
    };

    await bootstrapGarageHttp(
      {
        GARAGE_ADMIN_URL: 'http://garage:3903',
        GARAGE_ADMIN_TOKEN: 'admin-tok',
        S3_ACCESS_KEY_ID: 'GK1234',
        S3_SECRET_ACCESS_KEY: 'secret-5678',
      },
      fakeFetch,
    );

    expect(calls).toContain('POST /v2/ApplyClusterLayout');
    expect(calls).toContain('POST /v2/ImportKey');
    expect([...createdBuckets.keys()].sort()).toEqual([
      'mosetta-cdn',
      'mosetta-code',
      'mosetta-code-private',
      'mosetta-projects',
    ]);
    const webCalls = calls.filter((c) => c.startsWith('POST /v2/UpdateBucket'));
    expect(webCalls).toHaveLength(2);
  });

  it('applies pending SQL migrations idempotently and uploads prebuilt seed files', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-init-test-'));
    const migDir = path.join(tmp, 'migrations');
    const seedDir = path.join(tmp, 'seed');
    fs.mkdirSync(migDir, { recursive: true });
    fs.writeFileSync(path.join(migDir, '0001_init.sql'), 'CREATE TABLE demo (id TEXT);');
    fs.mkdirSync(path.join(seedDir, 'platform', 'public'), { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'platform', 'public', 'modules.json'), '[]');

    const executedSql: string[] = [];
    const uploadedUrls: string[] = [];

    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v2/pipeline')) {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { requests: { type: string; stmt?: { sql: string } }[] };
        const results = body.requests.map((req) => {
          if (req.type !== 'execute' || !req.stmt) return { type: 'ok', response: { type: 'close' } };
          executedSql.push(req.stmt.sql);
          return {
            type: 'ok',
            response: {
              type: 'execute',
              result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null },
            },
          };
        });
        return Promise.resolve(Response.json({ results }));
      }
      if (init?.method === 'PUT') {
        uploadedUrls.push(url);
        return Promise.resolve(new Response('', { status: 200 }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    try {
      await applyMigrations({ SQLD_URL: 'http://sqld:8080', PLATFORM_DOMAIN: 'example.test' }, { migrationsDir: migDir, fetchImpl: fakeFetch });
      expect(executedSql).toContain('CREATE TABLE demo (id TEXT)');
      expect(executedSql.some((s) => s.includes('INSERT INTO _mosetta_migrations'))).toBe(true);
      expect(executedSql.filter((s) => s.includes('INSERT INTO projects')).length).toBe(3);
      expect(executedSql.some((s) => s.includes('INSERT OR IGNORE INTO project_scopes'))).toBe(true);
      expect(executedSql.some((s) => s.includes('INSERT OR IGNORE INTO project_roles'))).toBe(true);
      expect(executedSql.some((s) => s.includes('INSERT INTO tile_palettes'))).toBe(true);
      expect(executedSql.some((s) => s.includes('INSERT INTO palette_attachments'))).toBe(true);

      const count = await uploadPrebuiltSeeds(
        {
          S3_INTERNAL_ENDPOINT: 'http://garage:3900',
          S3_ACCESS_KEY_ID: 'GK1234',
          S3_SECRET_ACCESS_KEY: 'secret-5678',
        },
        { seedDir, fetchImpl: fakeFetch },
      );
      expect(count).toBe(1);
      expect(uploadedUrls).toEqual(['http://garage:3900/mosetta-code/platform/modules.json']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
