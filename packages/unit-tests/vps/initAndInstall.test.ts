import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { declareAtomicReleaseStore, RELEASE_STORE_CONTRACT_HEADER, RELEASE_STORE_CONTRACT_KEY, RELEASE_STORE_CONTRACT_VERSION } from '../../stores/src/releaseContract.mjs';
import { PALETTE_ID_RE, REGISTRY_MIGRATIONS } from '../../tenancy/src/tenancy';
import {
  applyMigrations,
  bootstrapGarageHttp,
  splitSqlStatements,
  uploadPrebuiltSeeds,
} from '../../../deploy/vps/init/entrypoint.mjs';
import {
  compareVersionStrings,
  parseCanonicalBlueprintRef,
  parseCanonicalTileId,
} from '../../../deploy/vps/seed.mjs';
import { withMutableObjects } from '../../../deploy/vps/seed-mutable-objects.mjs';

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
    const keys = new Map<string, string>();
    const readerGrants = new Map<string, { read: boolean; write: boolean; owner: boolean }>();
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
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      if (url.pathname === '/v2/GetKeyInfo') {
        return Promise.resolve(keys.has(url.searchParams.get('id')!) ? Response.json({}) : new Response(null, { status: 404 }));
      }
      if (url.pathname === '/v2/ImportKey') {
        keys.set(body.accessKeyId, body.name);
        return Promise.resolve(Response.json({ accessKeyId: body.accessKeyId }));
      }
      if (url.pathname === '/v2/UpdateKey') {
        expect(body.deny.createBucket).toBe(true);
        return Promise.resolve(Response.json({ buckets: Array.from(readerGrants.keys(), (id) => ({ id })) }));
      }
      if (url.pathname === '/v2/DenyBucketKey') {
        const old = readerGrants.get(body.bucketId)!;
        readerGrants.set(body.bucketId, {
          read: old.read && !body.permissions.read, write: old.write && !body.permissions.write, owner: old.owner && !body.permissions.owner,
        });
        return Promise.resolve(Response.json({}));
      }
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
        if (url.pathname === '/v2/AllowBucketKey' && keys.get(body.accessKeyId) === 'mosetta-public-read') {
          readerGrants.set(body.bucketId, body.permissions);
        }
        return Promise.resolve(Response.json({ ok: true }));
      }
      return Promise.resolve(new Response('unexpected', { status: 500 }));
    };

    const legacyEnv = {
      GARAGE_ADMIN_URL: 'http://garage:3903',
      GARAGE_ADMIN_TOKEN: 'admin-tok',
      S3_ACCESS_KEY_ID: 'GK1234',
      S3_SECRET_ACCESS_KEY: 'secret-5678',
      PLATFORM_INTERNAL_SECRET: 'local-migration-fixture'.repeat(2),
    };
    await bootstrapGarageHttp(legacyEnv, fakeFetch);
    readerGrants.set('old-private-fixture', { read: true, write: true, owner: true });
    await bootstrapGarageHttp(legacyEnv, fakeFetch);
    expect(keys.size).toBe(2);
    expect(readerGrants).toEqual(new Map([
      ['bkt-mosetta-code', { read: true, write: false, owner: false }],
      ['bkt-mosetta-cdn', { read: true, write: false, owner: false }],
      ['old-private-fixture', { read: false, write: false, owner: false }],
    ]));

    expect(calls).toContain('POST /v2/ApplyClusterLayout');
    expect(calls).toContain('POST /v2/ImportKey');
    expect([...createdBuckets.keys()].sort()).toEqual([
      'mosetta-cdn',
      'mosetta-code',
      'mosetta-code-private',
      'mosetta-projects',
    ]);
    const webCalls = calls.filter((c) => c.startsWith('POST /v2/UpdateBucket'));
    expect(webCalls).toHaveLength(4);
  });

  it('applies pending SQL migrations idempotently and uploads prebuilt seed files', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-init-test-'));
    const migDir = path.join(tmp, 'migrations');
    const seedDir = path.join(tmp, 'seed');
    fs.mkdirSync(migDir, { recursive: true });
    fs.writeFileSync(path.join(migDir, '0001_init.sql'), 'CREATE TABLE demo (id TEXT);');
    for (const side of ['public', 'private']) {
      const dir = path.join(seedDir, 'platform', side);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.json'), '{"version":1,"palettes":{}}');
    }
    fs.writeFileSync(path.join(seedDir, 'platform', 'public', 'pages.json'), '[]');

    const executedSql: string[] = [];
    const uploadedUrls: string[] = [];
    const objects = new Map<string, { bytes: string; tag: string }>();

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
      const prior = objects.get(url);
      if (init?.method === 'PUT') {
        const headers = new Headers(init.headers);
        if (headers.get('if-none-match') === '*' && prior || headers.has('if-match') && headers.get('if-match') !== prior?.tag) {
          return Promise.resolve(new Response(null, { status: 412 }));
        }
        uploadedUrls.push(url);
        const tag = `"${uploadedUrls.length}"`;
        objects.set(url, { bytes: Buffer.from(init.body as Uint8Array).toString(), tag });
        return Promise.resolve(new Response(null, { headers: { etag: tag } }));
      }
      const response = prior ? new Response(prior.bytes, { headers: { etag: prior.tag } }) : new Response('not found', { status: 404 });
      return Promise.resolve(url.endsWith('/' + RELEASE_STORE_CONTRACT_KEY) ? declareAtomicReleaseStore(response) : response);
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
      expect(uploadedUrls).toContain('http://garage:3900/mosetta-code/projects/platform/pages.json');
      expect(uploadedUrls.at(-1)).toBe('http://garage:3900/mosetta-code-private/projects/platform/index.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses an incomplete prebuilt catalogue before contacting storage', async () => {
    const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-incomplete-seed-'));
    try {
      const publicDir = path.join(seedDir, 'api', 'public');
      fs.mkdirSync(publicDir, { recursive: true });
      fs.writeFileSync(path.join(publicDir, 'index.json'), JSON.stringify({
        version: 1, palettes: { example: { latest: '1.0.0', versions: ['1.0.0'] } },
      }));
      const fetchImpl = () => {
        throw new Error('unexpected storage request');
      };
      await expect(uploadPrebuiltSeeds({ S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: 'fixture' }, { seedDir, fetchImpl }))
        .rejects.toThrow('missing or mismatched release manifest');
    } finally {
      fs.rmSync(seedDir, { recursive: true, force: true });
    }
  });

  it('only declares the release contract from the seed SQL adapter while Garage remains an ordinary raw store', async () => {
    const registry = new DatabaseSync(':memory:');
    const methods: string[] = [];
    const raw = {
      request(method: string) {
        methods.push(method);
        return Promise.resolve(new Response(null, { status: 404 }));
      },
    };
    const db = {
      run: (sql: string, args: string[]) => Promise.resolve({ meta: { changes: Number(registry.prepare(sql).run(...args).changes) } }),
      query: (sql: string, args: string[]) => Promise.resolve(registry.prepare(sql).all(...args)),
    };
    const roles = { enabled: true, codeBucket: 'code', codePrivateBucket: 'private', projectsBucket: 'projects' };
    const relative = 'projects/platform/' + RELEASE_STORE_CONTRACT_KEY;
    try {
      const managed = withMutableObjects(raw, db, roles);
      const disabled = withMutableObjects(raw, db, { ...roles, enabled: false });
      for (const bucket of [roles.codeBucket, roles.codePrivateBucket]) {
        const unclaimed = await managed.request('GET', bucket, relative);
        expect(unclaimed.status).toBe(404);
        expect(unclaimed.headers.get(RELEASE_STORE_CONTRACT_HEADER)).toBe(RELEASE_STORE_CONTRACT_VERSION);
        expect((await disabled.request('GET', bucket, relative)).headers.has(RELEASE_STORE_CONTRACT_HEADER)).toBe(false);
        expect((await managed.request('PUT', bucket, relative, { body: 'fixture', ifNoneMatch: '*' })).status).toBe(200);
        const stored = await managed.request('GET', bucket, relative);
        expect(stored.headers.get(RELEASE_STORE_CONTRACT_HEADER)).toBe(RELEASE_STORE_CONTRACT_VERSION);
        expect(await stored.text()).toBe('fixture');
      }
      expect(methods.every((method) => method === 'GET')).toBe(true);
    } finally {
      registry.close();
    }
  });

  it('orders SemVer 2.0.0 prereleases and guards non-__palette__ distribution tiles in seed.mjs', () => {
    expect(compareVersionStrings('1.0.0-rc.1', '1.0.0')).toBeLessThan(0);
    expect(compareVersionStrings('1.0.0-alpha.10', '1.0.0-alpha.2')).toBeGreaterThan(0);
    expect(compareVersionStrings('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0);
    expect(compareVersionStrings('1.0.0+1', '1.0.0+2')).toBe(0);
    expect(parseCanonicalTileId('@acme/ui@1.0.0/__palette__/distribution')).toEqual({
      pkg: '@acme/ui',
      version: '1.0.0',
      tile: '__palette__',
      facet: 'distribution',
    });
    expect(parseCanonicalTileId('@acme/ui@1.0.0/forms/distribution')).toBeNull();
    expect(parseCanonicalBlueprintRef('@acme/ui@1.0.0/forms/distribution')).toEqual({
      pkg: '@acme/ui',
      version: '1.0.0',
      tile: 'forms/distribution',
      facet: 'component',
    });
  });

  it('reconciles pre-squash 0045..0048 schema when 0001_init is already recorded and assigns valid @mosetta/platform palette id', async () => {
    const pre0045Sql = REGISTRY_MIGRATIONS[0].sql
      .replace(', dismissed_at INTEGER', '')
      .replace('\n, id TEXT);', ');')
      .replace('\n, palette_id TEXT);', ');')
      .replace(/CREATE TABLE project_domains \([\s\S]*?\);\n\n/, '')
      .replace(/CREATE TABLE project_external_tile_hosts \([\s\S]*?\);\n\n/, '')
      .replace('CREATE INDEX project_domains_by_project ON project_domains(project_id);\n\n', '')
      .replace('CREATE INDEX project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id);\n\n', '')
      .replace('CREATE UNIQUE INDEX tile_palettes_id ON tile_palettes(id);\n', '')
      .replace(
        /CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN[\s\S]*?END;/,
        'CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN SELECT 1; END;',
      );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-init-catchup-'));
    const migDir = path.join(tmp, 'migrations');
    fs.mkdirSync(migDir, { recursive: true });
    fs.writeFileSync(path.join(migDir, '0001_init.sql'), REGISTRY_MIGRATIONS[0].sql);

    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.exec(pre0045Sql);
    db.prepare('INSERT INTO _mosetta_migrations (name, applied_at) VALUES (\'0001_init\', \'2026-11-23T00:00:00Z\')').run();

    const encodeCell = (val: unknown) => {
      if (val === null || val === undefined) return { type: 'null' };
      if (typeof val === 'number' || typeof val === 'bigint') return { type: 'integer', value: String(val) };
      return { type: 'text', value: typeof val === 'string' ? val : JSON.stringify(val) };
    };
    const decodeArg = (arg: { type: string; value?: string }) => (
      arg.type === 'null' ? null : arg.type === 'integer' ? Number(arg.value) : (arg.value ?? null)
    );
    const encodeRows = (rows: Record<string, unknown>[], columns: string[]) => rows.map(
      (row) => columns.map((c) => encodeCell(row[c])),
    );

    const sqliteHranaFetch: typeof fetch = (_input, init) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        requests: { type: string; stmt?: { sql: string; args?: { type: string; value?: string }[] } }[];
      };
      const results = body.requests.map((req) => {
        if (req.type !== 'execute' || !req.stmt) return { type: 'ok', response: { type: 'close' } };
        const trimmed = req.stmt.sql.trim();
        if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(trimmed)) {
          db.exec(trimmed);
          return { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null } } };
        }
        const args = (req.stmt.args ?? []).map(decodeArg);
        const stmt = db.prepare(trimmed);
        const columns = stmt.columns().map((c) => c.name);
        if (columns.length > 0) {
          const rows = stmt.all(...args as never[]) as Record<string, unknown>[];
          return {
            type: 'ok',
            response: {
              type: 'execute',
              result: {
                cols: columns.map((name) => ({ name })),
                rows: encodeRows(rows, columns),
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }
        const runRes = stmt.run(...args as never[]);
        return {
          type: 'ok',
          response: {
            type: 'execute',
            result: {
              cols: [],
              rows: [],
              affected_row_count: Number(runRes.changes),
              last_insert_rowid: runRes.lastInsertRowid ? String(runRes.lastInsertRowid) : null,
            },
          },
        };
      });
      return Promise.resolve(Response.json({ results }));
    };

    try {
      await applyMigrations(
        { SQLD_URL: 'http://sqld:8080', PLATFORM_DOMAIN: 'mosetta.link' },
        { migrationsDir: migDir, fetchImpl: sqliteHranaFetch },
      );

      const tableNames = (db.prepare(
        'SELECT name FROM sqlite_schema WHERE type = \'table\' AND name IN (\'project_external_tile_hosts\', \'project_domains\') ORDER BY name',
      ).all() as { name: string }[]).map((r) => r.name);
      expect(tableNames).toEqual(['project_domains', 'project_external_tile_hosts']);

      const cabinetPalette = db.prepare('SELECT id, brand FROM tile_palettes WHERE brand = \'@mosetta/platform\'').get() as {
        id: string;
        brand: string;
      };
      expect(cabinetPalette.id).toMatch(PALETTE_ID_RE);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
