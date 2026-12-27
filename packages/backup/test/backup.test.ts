import { SqlMutableObjects } from '@mosetta/sqlite-http/mutableObjects';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { d1Like, migrated } from '../../tenancy/test/sqlite';
import {
  BackupConfigError,
  BackupCryptoError,
  BackupEnvelopeCrypto,
  BackupIntegrityError,
  INSTANCE_BACKUP_FORMAT,
  InstanceBackupService,
  S3BackupBucketClient,
  SITE_ARCHIVE_FORMAT,
  SitePortabilityService,
  SqldDumpClient,
  parseCliArgs,
  parseDotEnv,
  pruneOrphanBlobs,
  runBackupCli,
  sha256Hex,
} from '../src/index';
import * as backupRuntime from '../src/runtime';
import { SqlSiteArchiveBucket } from '../src/sqlSiteArchiveBucket';

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

class MockS3Store {
  readonly buckets = new Map<string, Map<string, { bytes: Uint8Array; etag: string; contentType: string }>>();

  pageSize = 100;

  put(bucket: string, key: string, bytes: Uint8Array, contentType = 'application/octet-stream'): void {
    let map = this.buckets.get(bucket);
    if (!map) {
      map = new Map();
      this.buckets.set(bucket, map);
    }
    map.set(key, { bytes: bytes.slice(), etag: `"${sha256Hex(bytes).slice(0, 32)}"`, contentType });
  }

  get(bucket: string, key: string): { bytes: Uint8Array; etag: string; contentType: string } | undefined {
    return this.buckets.get(bucket)?.get(key);
  }

  fetch: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const segments = url.pathname.replace(/^\/+/, '').split('/');
    const bucket = decodeURIComponent(segments[0] ?? '');
    const key = segments.slice(1).map((s) => decodeURIComponent(s)).join('/');

    if (method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const token = Number(url.searchParams.get('continuation-token') ?? '0');
      const map = this.buckets.get(bucket);
      if (!map) return Promise.resolve(new Response('Not found', { status: 404 }));
      const matching = [...map.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      if (url.searchParams.get('delimiter') === '/') {
        const folders = [...new Set(matching.flatMap(([k]) => {
          const index = k.indexOf('/', prefix.length);
          return index < 0 ? [] : [k.slice(0, index + 1)];
        }))];
        const page = folders.slice(token, token + this.pageSize);
        const more = token + page.length < folders.length;
        return Promise.resolve(new Response('<ListBucketResult>' + page.map(folder => `<CommonPrefixes><Prefix>${folder}</Prefix></CommonPrefixes>`).join('')
          + `<IsTruncated>${more}</IsTruncated><NextContinuationToken>${token + page.length}</NextContinuationToken></ListBucketResult>`));
      }
      const slice = matching.slice(token, token + this.pageSize);
      const next = token + this.pageSize < matching.length ? String(token + this.pageSize) : '';
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<ListBucketResult>',
        `<IsTruncated>${next ? 'true' : 'false'}</IsTruncated>`,
        ...(next ? [`<NextContinuationToken>${next}</NextContinuationToken>`] : []),
        ...slice.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.bytes.byteLength}</Size><ETag>${v.etag}</ETag></Contents>`),
        '</ListBucketResult>',
      ].join('');
      return Promise.resolve(new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } }));
    }

    if (method === 'GET') {
      const item = this.get(bucket, key);
      if (!item) return Promise.resolve(new Response('Not found', { status: 404 }));
      const copy = new Uint8Array(new ArrayBuffer(item.bytes.byteLength));
      copy.set(item.bytes);
      return Promise.resolve(new Response(copy, {
        status: 200,
        headers: { 'content-type': item.contentType, etag: item.etag },
      }));
    }

    if (method === 'PUT') {
      const copySource = new Headers(init?.headers).get('x-amz-copy-source');
      if (copySource) {
        const [fromBucket, ...segments] = copySource.slice(1).split('/').map(decodeURIComponent);
        const source = this.get(fromBucket, segments.join('/'));
        if (!source) return Promise.resolve(new Response(null, { status: 404 }));
        this.put(bucket, key, source.bytes, source.contentType);
        return Promise.resolve(new Response('<CopyObjectResult><ETag>copy</ETag></CopyObjectResult>'));
      }
      const body = init?.body instanceof ArrayBuffer
        ? new Uint8Array(init.body)
        : init?.body instanceof Uint8Array
          ? init.body
          : ENCODER.encode(typeof init?.body === 'string' ? init.body : '');
      const headers = new Headers(init?.headers);
      const match = headers.get('if-match');
      if (match && this.get(bucket, key)?.etag !== match) return Promise.resolve(new Response(null, { status: 412 }));
      this.put(bucket, key, body, headers.get('content-type') ?? 'application/octet-stream');
      return Promise.resolve(new Response(null, { status: 200, headers: { etag: this.get(bucket, key)!.etag } }));
    }

    if (method === 'DELETE') {
      this.buckets.get(bucket)?.delete(key);
      return Promise.resolve(new Response(null, { status: 204 }));
    }

    return Promise.resolve(new Response('Method not allowed', { status: 405 }));
  };
}

class MockSqldServer {
  readonly dumps = new Map<string, string>();

  readonly restored = new Map<string, string>();

  readonly provisioned: string[] = [];

  projects: Array<{ id: string; subdomain: string; namespace: string; palettes: string[] }> = [];

  integrityResult = 'ok';

  fetch: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();

    const createMatch = /^\/v1\/namespaces\/([^/]+)\/create$/.exec(url.pathname);
    if (method === 'POST' && createMatch) {
      this.provisioned.push(decodeURIComponent(createMatch[1]));
      return Promise.resolve(new Response('{}', { status: 200 }));
    }

    if (method === 'GET' && url.pathname.endsWith('/dump')) {
      const nsMatch = /^\/ns\/([^/]+)\/dump$/.exec(url.pathname);
      const ns = nsMatch ? decodeURIComponent(nsMatch[1]) : 'default';
      const sql = this.dumps.get(ns);
      if (!sql) return Promise.resolve(Response.json({ error: `Namespace \`${ns}\` doesn't exist` }, { status: 404 }));
      return Promise.resolve(new Response(sql, { status: 200, headers: { 'content-type': 'text/plain' } }));
    }

    if (method === 'POST' && url.pathname.endsWith('/v2/pipeline')) {
      const nsMatch = /^\/ns\/([^/]+)\/v2\/pipeline$/.exec(url.pathname);
      const ns = nsMatch ? decodeURIComponent(nsMatch[1]) : 'default';
      const bodyStr = typeof init?.body === 'string' ? init.body : '{}';
      const payload = JSON.parse(bodyStr) as {
        requests: Array<{ type: string; sql?: string; stmt?: { sql: string } }>;
      };
      const results = payload.requests.map((req) => {
        if (req.type === 'close') return { type: 'ok', response: { type: 'close' } };
        if (req.type === 'sequence') {
          this.restored.set(ns, req.sql ?? '');
          return { type: 'ok', response: { type: 'sequence' } };
        }
        const sql = req.stmt?.sql ?? '';
        if (sql.startsWith('SELECT id, subdomain,') && sql.includes('FROM projects')) {
          return {
            type: 'ok',
            response: {
              type: 'execute',
              result: {
                cols: [{ name: 'id' }, { name: 'subdomain' }, { name: 'namespace' }],
                rows: this.projects.map((p) => [
                  { type: 'text', value: p.id },
                  { type: 'text', value: p.subdomain },
                  { type: 'text', value: p.namespace },
                ]),
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }
        if (sql.includes('FROM palette_attachments')) {
          const rows = this.projects.flatMap((p) => p.palettes.map((brand) => [
            { type: 'text', value: p.id },
            { type: 'text', value: brand },
          ]));
          return {
            type: 'ok',
            response: {
              type: 'execute',
              result: { cols: [{ name: 'project_id' }, { name: 'brand' }], rows, affected_row_count: 0, last_insert_rowid: null },
            },
          };
        }
        if (sql.includes('PRAGMA integrity_check')) {
          return {
            type: 'ok',
            response: {
              type: 'execute',
              result: {
                cols: [{ name: 'integrity_check' }],
                rows: [[{ type: 'text', value: this.integrityResult }]],
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }
        return {
          type: 'ok',
          response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null } },
        };
      });
      return Promise.resolve(Response.json({ baton: null, base_url: null, results }));
    }

    return Promise.resolve(new Response('Not found', { status: 404 }));
  };
}

const CREDS = { accessKeyId: 'test-key', secretAccessKey: 'test-secret' };

describe('@mosetta/backup', () => {
  it('encrypts and decrypts secret envelopes with AES-256-GCM and rejects wrong keys or tampering', async () => {
    const key = '0123456789abcdef0123456789abcdef';
    const env1 = await BackupEnvelopeCrypto.encrypt('SECRETS_KEY=abc\n', key);
    const env2 = await BackupEnvelopeCrypto.encrypt('SECRETS_KEY=abc\n', key);
    // Per-call random salt & IV must produce different ciphertexts.
    expect(DECODER.decode(env1)).not.toBe(DECODER.decode(env2));

    const plain = await BackupEnvelopeCrypto.decrypt(env1, key);
    expect(DECODER.decode(plain)).toBe('SECRETS_KEY=abc\n');

    await expect(BackupEnvelopeCrypto.decrypt(env1, 'wrong-key-0123456789abcdef')).rejects.toBeInstanceOf(BackupCryptoError);
    await expect(BackupEnvelopeCrypto.encrypt('x', 'short')).rejects.toBeInstanceOf(BackupCryptoError);

    const parsed = JSON.parse(DECODER.decode(env1)) as { ct: string };
    parsed.ct = `${parsed.ct.slice(0, -2)}AA`;
    await expect(BackupEnvelopeCrypto.decrypt(ENCODER.encode(JSON.stringify(parsed)), key)).rejects.toBeInstanceOf(BackupCryptoError);
  });

  it('paginates ListObjectsV2 and performs incremental S3-to-S3 backup sync', async () => {
    const srcStore = new MockS3Store();
    srcStore.pageSize = 2;
    srcStore.put('mosetta-projects', 'a.json', ENCODER.encode('{"a":1}'));
    srcStore.put('mosetta-projects', 'b.json', ENCODER.encode('{"b":2}'));
    srcStore.put('mosetta-projects', 'c.json', ENCODER.encode('{"c":3}'));

    const dstStore = new MockS3Store();
    const srcClient = new S3BackupBucketClient({ endpoint: 'http://garage:3900', credentials: CREDS, fetch: srcStore.fetch });
    const dstClient = new S3BackupBucketClient({ endpoint: 'http://external-s3:9000', credentials: CREDS, fetch: dstStore.fetch });

    const listed = await srcClient.listAll('mosetta-projects');
    expect(listed.map((o) => o.key)).toEqual(['a.json', 'b.json', 'c.json']);

    const first = await dstClient.syncFrom({
      source: srcClient,
      sourceBucket: 'mosetta-projects',
      sourceObjects: listed,
      destBucket: 'backups',
      destPrefix: 'blobs/mosetta-projects/',
    });
    expect(first).toMatchObject({ listed: 3, uploaded: 3, skipped: 0 });

    // Second run with 1 modified object and 2 unchanged skips the 2 unchanged objects.
    srcStore.put('mosetta-projects', 'b.json', ENCODER.encode('{"b":222}'));
    const listed2 = await srcClient.listAll('mosetta-projects');
    const second = await dstClient.syncFrom({
      source: srcClient,
      sourceBucket: 'mosetta-projects',
      sourceObjects: listed2,
      destBucket: 'backups',
      destPrefix: 'blobs/mosetta-projects/',
    });
    expect(second).toMatchObject({ listed: 3, uploaded: 1, skipped: 2 });
  });

  it('runs full instance backup -> list -> verify -> restore -> prune with encrypted env', async () => {
    const srcS3Store = new MockS3Store();
    srcS3Store.put('mosetta-projects', 'projects/p1/pages/home.json', ENCODER.encode('{"title":"Home"}'));
    srcS3Store.put('mosetta-cdn', 'projects/p1/media/logo.png', new Uint8Array([1, 2, 3, 4]));

    const backupS3Store = new MockS3Store();
    const srcSqld = new MockSqldServer();
    srcSqld.projects = [{ id: 'p1', subdomain: 'demo', namespace: 'demo', palettes: ['landing'] }];
    srcSqld.dumps.set('default', 'BEGIN TRANSACTION;\nCREATE TABLE projects(id TEXT);\nCOMMIT;\n');
    srcSqld.dumps.set('app-p1', 'BEGIN TRANSACTION;\nCREATE TABLE notes(id INT);\nCOMMIT;\n');

    const srcS3 = new S3BackupBucketClient({ endpoint: 'http://garage:3900', credentials: CREDS, fetch: srcS3Store.fetch });
    const backupS3 = new S3BackupBucketClient({ endpoint: 'http://offsite-s3:9000', credentials: CREDS, fetch: backupS3Store.fetch });
    const sqld = new SqldDumpClient({
      url: 'http://sqld:8080',
      namespaceUrl: 'http://caddy:8082',
      namespaceMode: 'path',
      adminUrl: 'http://sqld:8081',
      fetch: srcSqld.fetch,
    });

    const encKey = 'super-secret-backup-key-32-bytes!';
    let tick = 1;
    const service = new InstanceBackupService({
      sourceS3: srcS3,
      sourceBuckets: ['mosetta-projects', 'mosetta-cdn'],
      sqld,
      backupS3,
      backupBucket: 'offsite-backups',
      backupPrefix: 'prod',
      encryptionKey: encKey,
      nodeId: 'vps10gb',
      now: () => new Date(Date.UTC(2026, 10, 30, 0, tick++, 0)),
      idSuffix: () => 'abc123',
    });

    const run1 = await service.backup({ envText: 'SECRETS_KEY=topsecret\n' });
    expect(run1.manifest.format).toBe(INSTANCE_BACKUP_FORMAT);
    expect(run1.manifest.databases.map((d) => d.namespace)).toEqual(['default', 'app-p1']);
    expect(run1.objectsUploaded).toBe(2);

    const run2 = await service.backup({ envText: 'SECRETS_KEY=topsecret\n', keepSnapshots: 1 });
    expect(run2.objectsUploaded).toBe(0);
    expect(run2.objectsSkipped).toBe(2);
    expect(run2.prunedSnapshots).toEqual([run1.snapshotId]);
    expect((await service.listSnapshots()).map((s) => s.snapshotId)).toEqual([run2.snapshotId]);

    const verified = await service.verifySnapshot(run2.snapshotId);
    expect(verified).toMatchObject({ ok: true, databasesChecked: 2, objectsChecked: 2, envVerified: true, errors: [] });

    // Restore into a completely fresh target VPS (empty S3 + empty sqld).
    const freshS3Store = new MockS3Store();
    const freshSqld = new MockSqldServer();
    const restoreSvc = new InstanceBackupService({
      sourceS3: new S3BackupBucketClient({ endpoint: 'http://new-garage:3900', credentials: CREDS, fetch: freshS3Store.fetch }),
      sourceBuckets: ['mosetta-projects', 'mosetta-cdn'],
      sqld: new SqldDumpClient({
        url: 'http://new-sqld:8080',
        namespaceUrl: 'http://new-caddy:8082',
        namespaceMode: 'path',
        adminUrl: 'http://new-sqld:8081',
        fetch: freshSqld.fetch,
      }),
      backupS3,
      backupBucket: 'offsite-backups',
      backupPrefix: 'prod',
      encryptionKey: encKey,
    });

    const restored = await restoreSvc.restoreSnapshot(run2.snapshotId);
    expect(restored.databasesRestored).toEqual(['default', 'app-p1']);
    expect(restored.objectsRestored).toBe(2);
    expect(restored.envText).toBe('SECRETS_KEY=topsecret\n');
    expect(freshSqld.provisioned).toEqual(['app-p1']);
    expect(freshSqld.restored.get('default')).toContain('CREATE TABLE projects');
    expect(DECODER.decode(freshS3Store.get('mosetta-projects', 'projects/p1/pages/home.json')!.bytes)).toBe('{"title":"Home"}');

    // Corrupt a DB dump in backup S3 and ensure verifySnapshot catches SHA-256 mismatch.
    const badDbPath = run2.manifest.databases[0].path;
    const orig = backupS3Store.get('offsite-backups', badDbPath)!;
    const tampered = orig.bytes.slice();
    tampered[tampered.byteLength - 1] ^= 0xff;
    backupS3Store.put('offsite-backups', badDbPath, tampered);
    await expect(restoreSvc.restoreSnapshot(run2.snapshotId)).rejects.toThrow();
  });

  it('exports and imports a single site as a portable verified .tar.gz archive', async () => {
    const srcS3Store = new MockS3Store();
    const heroPng = new Uint8Array(readFileSync(new URL('../../media/test/fixtures/signature.png', import.meta.url)));
    srcS3Store.put('mosetta-projects', 'projects/p-site/pages/home/page.json', ENCODER.encode('{"pattern":"/"}'));
    srcS3Store.put('mosetta-projects', 'projects/p-site/__mosetta_media__/staging/tmp', ENCODER.encode('skip-me'));
    srcS3Store.put('mosetta-cdn', 'projects/p-site/media/hero.png', heroPng, 'image/png');

    const srcSqld = new MockSqldServer();
    srcSqld.projects = [{ id: 'p-site', subdomain: 'landing', namespace: 'landing', palettes: ['landing'] }];
    srcSqld.dumps.set('app-p-site', 'BEGIN TRANSACTION;\nCREATE TABLE leads(email TEXT);\nCOMMIT;\n');

    const exporter = new SitePortabilityService({
      s3: new S3BackupBucketClient({ endpoint: 'http://garage:3900', credentials: CREDS, fetch: srcS3Store.fetch }),
      projectsBucket: 'mosetta-projects',
      cdnBucket: 'mosetta-cdn',
      sqld: new SqldDumpClient({ url: 'http://sqld:8080', namespaceUrl: 'http://caddy:8082', namespaceMode: 'path', fetch: srcSqld.fetch }),
    });

    const exported = await exporter.exportSite('landing');
    expect(exported.manifest.format).toBe(SITE_ARCHIVE_FORMAT);
    expect(exported.manifest.hasAppDatabase).toBe(true);
    expect(exported.manifest.files.map((f) => f.path)).toEqual([
      'content/pages/home/page.json',
      'media/media/hero.png',
      'db/app.sql',
    ]);

    const dstS3Store = new MockS3Store();
    const dstSqld = new MockSqldServer();
    const dstAppClient = new SqldDumpClient({
      url: 'http://new-sqld:8080',
      namespaceUrl: 'http://new-caddy:8082',
      namespaceMode: 'path',
      adminUrl: 'http://new-sqld:8081',
      fetch: dstSqld.fetch,
    });
    const registry = migrated();
    try {
      const importer = new SitePortabilityService({
        s3: new S3BackupBucketClient({ endpoint: 'http://new-garage:3900', credentials: CREDS, fetch: dstS3Store.fetch }),
        projectsBucket: 'mosetta-projects',
        cdnBucket: 'mosetta-cdn',
        sqld: {
          registryDatabase: () => d1Like(registry),
          listProjects: () => dstAppClient.listProjects(),
          dumpNamespace: (namespace) => dstAppClient.dumpNamespace(namespace),
          restoreNamespace: (namespace, bytes) => dstAppClient.restoreNamespace(namespace, bytes),
        },
      });

      const imported = await importer.importSite(exported.archiveBytes, { targetProjectId: 'p-target' });
      expect(imported).toMatchObject({
        targetProjectId: 'p-target',
        contentFilesRestored: 1,
        mediaFilesRestored: 1,
        appDatabaseRestored: true,
      });
      expect(DECODER.decode(dstS3Store.get('mosetta-projects', 'projects/p-target/pages/home/page.json')!.bytes)).toBe('{"pattern":"/"}');
      expect(dstS3Store.get('mosetta-cdn', 'projects/p-target/media/hero.png')?.bytes).toEqual(heroPng);
      expect(dstSqld.provisioned).toEqual(['app-p-target']);
      expect(dstSqld.restored.get('app-p-target')).toContain('CREATE TABLE leads');

      // Empty/corrupt tar fails integrity check.
      await expect(importer.importSite(exported.archiveBytes.slice(0, 10))).rejects.toThrow();
      expect(BackupIntegrityError).toBeDefined();
    } finally {
      registry.close();
    }
  });

  it('parses CLI arguments, dotenv files, and prints usage on --help', async () => {
    const parsed = parseCliArgs(['restore', 'latest', '--no-buckets', '--env-out=/tmp/.env', '--keep', '14']);
    expect(parsed.command).toBe('restore');
    expect(parsed.positionals).toEqual(['latest']);
    expect(parsed.flags.get('no-buckets')).toBe(true);
    expect(parsed.flags.get('env-out')).toBe('/tmp/.env');
    expect(parsed.flags.get('keep')).toBe('14');

    const backupFlags = parseCliArgs(['backup', '--keep', '7', '--prune-blobs']);
    expect(backupFlags.command).toBe('backup');
    expect(backupFlags.flags.get('keep')).toBe('7');
    expect(backupFlags.flags.get('prune-blobs')).toBe(true);

    const pruneCmd = parseCliArgs(['prune-blobs', '--env-file', '/tmp/.env']);
    expect(pruneCmd.command).toBe('prune-blobs');
    expect(pruneCmd.flags.get('env-file')).toBe('/tmp/.env');

    const dotEnv = parseDotEnv('# comment\nFOO=bar\nQUOTED="hello=world"\nEMPTY=\n');
    expect(dotEnv).toEqual({ FOO: 'bar', QUOTED: 'hello=world', EMPTY: '' });

    const code = await runBackupCli(['--help'], {});
    expect(code).toBe(0);
  });

  it('prunes only unreferenced orphan blobs and safely no-ops when zero snapshots exist', async () => {
    const srcS3Store = new MockS3Store();
    const backupS3Store = new MockS3Store();
    const srcSqld = new MockSqldServer();
    srcSqld.projects = [{ id: 'p1', subdomain: 'demo', namespace: 'demo', palettes: ['landing'] }];
    srcSqld.dumps.set('default', 'BEGIN TRANSACTION;\nCREATE TABLE projects(id TEXT);\nCOMMIT;\n');

    const srcS3 = new S3BackupBucketClient({ endpoint: 'http://garage:3900', credentials: CREDS, fetch: srcS3Store.fetch });
    const backupS3 = new S3BackupBucketClient({ endpoint: 'http://offsite-s3:9000', credentials: CREDS, fetch: backupS3Store.fetch });
    const sqld = new SqldDumpClient({
      url: 'http://sqld:8080',
      namespaceUrl: 'http://caddy:8082',
      namespaceMode: 'path',
      fetch: srcSqld.fetch,
    });

    let tick = 1;
    const service = new InstanceBackupService({
      sourceS3: srcS3,
      sourceBuckets: ['mosetta-projects', 'mosetta-cdn'],
      sqld,
      backupS3,
      backupBucket: 'offsite-backups',
      backupPrefix: 'prod',
      now: () => new Date(Date.UTC(2026, 10, 30, 1, tick++, 0)),
      idSuffix: () => 'gc0001',
    });

    // Safety guard: with 0 snapshots, pre-existing blobs must NEVER be deleted.
    backupS3Store.put('offsite-backups', 'prod/blobs/mosetta-projects/projects/p1/preexisting.json', ENCODER.encode('keep'));
    backupS3Store.put('offsite-backups', 'prod/blobs/mosetta-cdn/projects/p1/preexisting.bin', new Uint8Array([1, 2, 3]));
    const safeNoOp = await service.pruneOrphanBlobs();
    expect(safeNoOp).toMatchObject({
      snapshotsScanned: 0,
      blobsScanned: 2,
      blobsKept: 2,
      blobsDeleted: 0,
      bytesReclaimed: 0,
      deletedKeys: [],
    });
    expect(safeNoOp.skippedReason).toBeTruthy();
    expect(backupS3Store.get('offsite-backups', 'prod/blobs/mosetta-projects/projects/p1/preexisting.json')).toBeDefined();
    expect(backupS3Store.get('offsite-backups', 'prod/blobs/mosetta-cdn/projects/p1/preexisting.bin')).toBeDefined();

    // Snapshot 1: shared + onlySnap1 + snap1And2.
    const onlySnap1Bytes = ENCODER.encode('{"v":"snap1-only"}');
    const snap1And2Bytes = ENCODER.encode('{"v":"snap1-and-2"}');
    const onlySnap2Bytes = new Uint8Array([10, 20, 30, 40, 50]);
    srcS3Store.buckets.set('mosetta-cdn', new Map());
    srcS3Store.put('mosetta-projects', 'projects/p1/shared.json', ENCODER.encode('{"v":"shared"}'));
    srcS3Store.put('mosetta-projects', 'projects/p1/only-snap1.json', onlySnap1Bytes);
    srcS3Store.put('mosetta-projects', 'projects/p1/snap1-and-2.json', snap1And2Bytes);

    const run1 = await service.backup();
    // Pre-existing unreferenced blobs are cleaned once at least one snapshot exists.
    const gcAfterRun1 = await service.pruneOrphanBlobs();
    expect(gcAfterRun1.snapshotsScanned).toBe(1);
    expect(gcAfterRun1.blobsDeleted).toBe(2);
    expect(gcAfterRun1.deletedKeys).toEqual([
      'prod/blobs/mosetta-cdn/projects/p1/preexisting.bin',
      'prod/blobs/mosetta-projects/projects/p1/preexisting.json',
    ]);

    // Snapshot 2: remove only-snap1.json from source, add only-snap2.bin.
    srcS3Store.buckets.get('mosetta-projects')!.delete('projects/p1/only-snap1.json');
    srcS3Store.put('mosetta-cdn', 'projects/p1/only-snap2.bin', onlySnap2Bytes);
    const run2 = await service.backup();

    // Both snap1 and snap2 are retained -> ALL 4 blobs are referenced by at least one retained snapshot.
    const gcWhileBothRetained = await service.pruneOrphanBlobs();
    expect(gcWhileBothRetained).toMatchObject({ snapshotsScanned: 2, blobsScanned: 0, blobsDeleted: 0 });
    const stored = (snapshot: string, bytes: Uint8Array) => backupS3Store.get('offsite-backups', `prod/snapshots/${snapshot}/objects/${sha256Hex(bytes)}`);
    expect(stored(run1.snapshotId, onlySnap1Bytes)).toBeDefined();
    expect(stored(run2.snapshotId, snap1And2Bytes)).toBeDefined();

    // Snapshot 3: remove snap1-and-2.json and only-snap2.bin, add only-snap3.json; keep 2 snapshots + pruneBlobs.
    srcS3Store.buckets.get('mosetta-projects')!.delete('projects/p1/snap1-and-2.json');
    srcS3Store.buckets.get('mosetta-cdn')!.delete('projects/p1/only-snap2.bin');
    srcS3Store.put('mosetta-projects', 'projects/p1/only-snap3.json', ENCODER.encode('{"v":"snap3"}'));

    const run3 = await service.backup({ keepSnapshots: 2, pruneBlobs: true });
    expect(run3.prunedSnapshots).toEqual([run1.snapshotId]);
    // snap2 and snap3 are retained; only-snap1.json was referenced ONLY by pruned snap1 -> deleted.
    expect(run3.prunedBlobs).toMatchObject({ snapshotsScanned: 2, blobsScanned: 0 });
    expect(stored(run1.snapshotId, onlySnap1Bytes)).toBeUndefined();
    expect(stored(run2.snapshotId, snap1And2Bytes)).toBeDefined();
    expect(stored(run2.snapshotId, onlySnap2Bytes)).toBeDefined();
    expect((await service.verifySnapshot(run2.snapshotId)).ok).toBe(true);
    expect((await service.verifySnapshot(run3.snapshotId)).ok).toBe(true);

    // Snapshot 4: keepSnapshots: 1 + pruneBlobs: true -> snap2 & snap3 pruned -> snap1-and-2.json and only-snap2.bin reclaimed.
    const run4 = await service.backup({ keepSnapshots: 1, pruneBlobs: true });
    expect(run4.prunedBlobs).toMatchObject({ snapshotsScanned: 1, blobsScanned: 0 });
    expect(stored(run2.snapshotId, snap1And2Bytes)).toBeUndefined();
    expect(stored(run2.snapshotId, onlySnap2Bytes)).toBeUndefined();
    expect((await service.verifySnapshot(run4.snapshotId)).ok).toBe(true);
    expect(pruneOrphanBlobs).toBe(backupRuntime.pruneOrphanBlobs);
  });

  it('restores independent revisions of a same-length object and rejects same-length corruption', async () => {
    const source = new MockS3Store();
    const destination = new MockS3Store();
    const sql = new MockSqldServer();
    sql.dumps.set('default', 'CREATE TABLE projects(id TEXT);');
    let next = 0;
    const service = new InstanceBackupService({
      sourceS3: new S3BackupBucketClient({ endpoint: 'http://source', credentials: CREDS, fetch: source.fetch }),
      sourceBuckets: ['assets'], backupBucket: 'backups',
      backupS3: new S3BackupBucketClient({ endpoint: 'http://dest', credentials: CREDS, fetch: destination.fetch }),
      sqld: new SqldDumpClient({ url: 'http://db', fetch: sql.fetch }), idSuffix: () => String(++next),
    });
    source.put('assets', 'page', ENCODER.encode('blue'));
    const first = await service.backup();
    source.put('assets', 'page', ENCODER.encode('gold'));
    const second = await service.backup();
    for (const [run, expected] of [[first, 'blue'], [second, 'gold']] as const) {
      await service.restoreSnapshot(run.snapshotId, { restoreDatabases: false });
      expect(DECODER.decode(source.get('assets', 'page')?.bytes)).toBe(expected);
    }
    // v1 used one mutable object per source path. An intact version is readable and substitution is reported.
    const historicalId = 'historical';
    const old = first.manifest.objects[0];
    const historical = { ...first.manifest, snapshotId: historicalId, format: 'mosetta-backup-v1', databases: [],
      objects: [{ bucket: old.bucket, key: old.key, size: old.size, etag: old.etag }] };
    destination.put('backups', 'snapshots/historical/manifest.json', ENCODER.encode(JSON.stringify(historical)));
    destination.put('backups', 'blobs/assets/page', ENCODER.encode('blue'));
    expect(await service.verifySnapshot(historicalId)).toMatchObject({ ok: true, warnings: [expect.stringContaining('ETag')] });
    destination.put('backups', 'blobs/assets/page', ENCODER.encode('pink'));
    expect((await service.verifySnapshot(historicalId)).ok).toBe(false);
    await expect(service.restoreSnapshot(historicalId, { restoreDatabases: false })).rejects.toThrow('Integrity mismatch');
    destination.put('backups', `snapshots/${first.snapshotId}/objects/${first.manifest.objects[0].sha256}`, ENCODER.encode('pink'));
    expect((await service.verifySnapshot(first.snapshotId)).ok).toBe(false);
    await expect(service.restoreSnapshot(first.snapshotId, { restoreDatabases: false })).rejects.toThrow('Integrity mismatch');
    expect(DECODER.decode(source.get('assets', 'page')?.bytes)).toBe('gold');
  });

  it('restores SQL object revisions and tombstones from independent instance snapshots', async () => {
    using primary = new DatabaseSync(':memory:');
    const overlay = new SqlMutableObjects(d1Like(primary));
    const source = new MockS3Store();
    const destination = new MockS3Store();
    const sqld = new MockSqldServer();
    const bucket = 'projects';
    const manifest = 'projects/p1/manifest.json';
    const deleted = 'projects/p2/manifest.json';
    const code = 'projects/site/index.json';
    source.put(bucket, manifest, ENCODER.encode('outdated'));
    source.put(bucket, deleted, ENCODER.encode('removed'));
    source.buckets.set('code', new Map());
    const legacy = (kind: string, key: string) => () => source.fetch(`http://source/${kind}/${key}`);
    const write = (kind: string, key: string, body: string | null) => overlay.write(kind, key, {
      body: body === null ? null : ENCODER.encode(body), ifMatch: null, ifNoneMatch: null,
      contentType: 'application/json', cacheControl: 'no-cache',
    }, legacy(kind, key));
    let afterDump: (() => Promise<void>) | undefined;
    const sourceFetch: typeof fetch = async (input, init) => {
      if (afterDump) {
        const publish = afterDump;
        afterDump = undefined;
        await publish();
      }
      return source.fetch(input, init);
    };
    let nextSnapshot = 0;
    const backup = new InstanceBackupService({
      sourceS3: new S3BackupBucketClient({ endpoint: 'http://source', credentials: CREDS, fetch: sourceFetch }),
      sourceBuckets: [bucket, 'code'], backupBucket: 'backups',
      backupS3: new S3BackupBucketClient({ endpoint: 'http://dest', credentials: CREDS, fetch: destination.fetch }),
      sqld: new SqldDumpClient({ url: 'http://db', fetch: sqld.fetch }), idSuffix: () => String(++nextSnapshot),
    });
    const schema = primary.prepare('SELECT sql FROM sqlite_schema WHERE name=\'vps_mutable_objects\'');
    const rows = () => primary.prepare(`SELECT 'INSERT INTO vps_mutable_objects VALUES (' ||
      quote(bucket) || ',' || quote(object_key) || ',' || quote(body) || ',' || quote(etag) || ',' ||
      quote(content_type) || ',' || quote(cache_control) || ');' AS sql FROM vps_mutable_objects ORDER BY bucket,object_key`).all();

    await write(bucket, deleted, null);
    await write('code', code, 'index');
    const publish = async (phase: string, immutable: string) => {
      source.put(bucket, `projects/p1/blobs/${immutable}`, ENCODER.encode(phase));
      const row = await write(bucket, manifest, `{"blob":"${immutable}"}`);
      expect(row?.etag).toBeTruthy();
      const create = schema.get()?.sql;
      if (typeof create !== 'string') throw new Error('Missing fixture overlay schema');
      sqld.dumps.set('default', `${create};\n${rows().map(({ sql }) => sql).join('\n')}`);
      return row!.etag;
    };
    const oldEtag = await publish('blue', 'old');
    let newEtag: string | null = null;
    afterDump = async () => {
      newEtag = await publish('gold', 'new');
    };
    const before = await backup.backup();
    const after = await backup.backup();
    expect(newEtag).toBeTruthy();
    expect(newEtag).not.toBe(oldEtag);

    for (const [run, phase, immutable, etag] of [[before, 'blue', 'old', oldEtag], [after, 'gold', 'new', newEtag]] as const) {
      expect((await backup.verifySnapshot(run.snapshotId)).ok).toBe(true);
      const restored = new MockS3Store();
      const restoredSqld = new MockSqldServer();
      const restore = new InstanceBackupService({
        sourceS3: new S3BackupBucketClient({ endpoint: 'http://restored', credentials: CREDS, fetch: restored.fetch }),
        sourceBuckets: [bucket, 'code'], backupBucket: 'backups',
        backupS3: new S3BackupBucketClient({ endpoint: 'http://dest', credentials: CREDS, fetch: destination.fetch }),
        sqld: new SqldDumpClient({ url: 'http://db', fetch: restoredSqld.fetch }),
      });
      await restore.restoreSnapshot(run.snapshotId);
      using restoredRegistry = new DatabaseSync(':memory:');
      restoredRegistry.exec(restoredSqld.restored.get('default')!);
      const logical = new SqlMutableObjects(d1Like(restoredRegistry));
      const fromRestored = (kind: string, key: string) => () => restored.fetch(`http://restored/${kind}/${key}`);
      const current = await logical.read(bucket, manifest, fromRestored(bucket, manifest));
      expect(current.etag).toBe(etag);
      expect(DECODER.decode(current.body!)).toBe(`{"blob":"${immutable}"}`);
      expect(DECODER.decode(restored.get(bucket, `projects/p1/blobs/${immutable}`)?.bytes)).toBe(phase);
      expect((await logical.read(bucket, deleted, fromRestored(bucket, deleted))).body).toBeNull();
      expect(DECODER.decode(restored.get(bucket, deleted)?.bytes)).toBe('removed');
      expect(DECODER.decode((await logical.read('code', code, fromRestored('code', code))).body!)).toBe('index');
    }
  });

  it('transfers the logical SQL-only manifest, omits tombstoned shadows, and refuses conflicting target bytes', async () => {
    using registry = new DatabaseSync(':memory:');
    for (const step of REGISTRY_MIGRATIONS) registry.exec(step.sql);
    const db = d1Like(registry);
    const source = new MockS3Store();
    const store = new SqlSiteArchiveBucket({ endpoint: 'http://source', credentials: CREDS, fetch: source.fetch }, db, 'content');
    const ids = ['source', 'target', 'busy', 'deleted'];
    for (const id of ids) {
      registry.prepare(`INSERT INTO projects(id,subdomain,status,ready,mode,storage_prefix,created_at)
        VALUES(?,?,'active',1,'shared',?,'2026-01-01')`).run(id, id, `projects/${id}/`);
    }
    registry.exec('INSERT INTO project_content_heads(project_id,revision,generation) VALUES (\'source\',1,\'source-1\')');
    registry.exec(`INSERT INTO project_scopes(project_id,id,title,title_key,created_at)
      VALUES ('source','common','Common','common','2026-01-01');
      INSERT INTO resource_ownership VALUES ('source','home','pages','pages/home','inc-home','common',1,'live');
      INSERT INTO project_content_entities(project_id,resource_id,kind,name,live_rev,next_rev)
      VALUES ('source','home','pages','home',1,2)`);
    const page = ENCODER.encode('{"title":"SQL published page"}');
    const digest = sha256Hex(page);
    const pageKey = `blobs/${digest}.json`;
    registry.prepare('INSERT INTO project_content_versions VALUES (\'source\',\'home\',1,\'published\',?,?,\'/\',NULL,10)').run(pageKey, digest);
    source.put('content', 'projects/source/' + pageKey, page);
    const sqld = {
      registryDatabase: () => db,
      listProjects: () => Promise.resolve(ids.map(id => ({ id, subdomain: id, namespace: id, palettes: [] }))),
      dumpNamespace: () => Promise.resolve(null),
    };
    const service = new SitePortabilityService({
      s3: store, projectsBucket: 'content', cdnBucket: 'media', sqlContentManifests: true, sqld,
    });
    const key = (id: string) => `projects/${id}/manifest.json`;
    const current = ENCODER.encode(JSON.stringify({
      version: 1, revision: 1, generation: 'source-1', config: {}, icon: null,
      routes: [{ pattern: '/', name: 'home', rev: 1, blob: pageKey }], gone: [], prefabs: {},
    }));
    await store.putSiteFile({ bucket: 'content', key: key('source'), bytes: current, contentType: 'application/json' });
    expect(source.get('content', key('source'))).toBeUndefined();
    source.put('content', 'projects/source/extra.json', ENCODER.encode('{}'));
    const exported = await service.exportSite('source');
    expect(exported.manifest.files).toContainEqual(expect.objectContaining({ path: 'content/manifest.json', sha256: sha256Hex(current) }));
    const first = await service.importSite(exported.archiveBytes, { targetProjectId: 'target' });
    expect(first.editorStateRestored).toBe(true);
    await expect(service.importSite(exported.archiveBytes, { targetProjectId: 'target' })).resolves.toEqual(first);
    expect(await store.getBytes('content', key('target'))).toMatchObject({ bytes: current });
    expect(await store.getBytes('content', 'projects/target/' + pageKey)).toMatchObject({ bytes: page });
    expect(source.get('content', key('target'))).toBeUndefined();

    const other = ENCODER.encode('different');
    await store.putSiteFile({ bucket: 'content', key: key('busy'), bytes: other });
    await expect(service.importSite(exported.archiveBytes, { targetProjectId: 'busy' })).rejects.toThrow('conflicts');
    expect(await store.getBytes('content', key('busy'))).toMatchObject({ bytes: other });
    expect(registry.prepare('SELECT revision FROM project_content_heads WHERE project_id=\'busy\'').get()).toBeUndefined();

    source.put('content', key('deleted'), ENCODER.encode('stale'));
    await new SqlMutableObjects(db).write('content', key('deleted'), {
      body: null, ifMatch: null, ifNoneMatch: null, cacheControl: null, contentType: null,
    }, () => source.fetch(`http://source/content/${key('deleted')}`));
    expect((await service.exportSite('deleted')).manifest.files).toEqual([]);
    source.put('content', key('source'), ENCODER.encode('raw shadow'));
    expect((await service.exportSite('source')).manifest.files).toEqual(exported.manifest.files);
    registry.exec('UPDATE project_content_heads SET revision=2, generation=\'source-2\' WHERE project_id=\'source\'');
    await expect(service.exportSite('source')).rejects.toThrow('disagrees with the captured editor head');
  });

  it('uses the captured object ETag to replace both S3 and SQL-backed bootstrap manifests', async () => {
    using registry = migrated();
    const source = new MockS3Store();
    const store = new SqlSiteArchiveBucket({ endpoint: 'http://source', credentials: CREDS, fetch: source.fetch }, d1Like(registry), 'content');
    const before = ENCODER.encode('starter');
    const after = ENCODER.encode('restored');
    for (const key of ['projects/target/manifest.json', 'projects/target/regular.json']) {
      const bucket = 'content';
      source.put(bucket, key, before);
      const initial = await store.getBytes(bucket, key);
      expect(initial?.bytes).toEqual(before);
      const file = { bucket, key, bytes: after, contentType: 'application/json' };
      await expect(store.replaceSiteFile(file, 'stale-etag')).rejects.toMatchObject({ status: 409 });
      expect((await store.getBytes(bucket, key))?.bytes).toEqual(before);
      const etag = await store.replaceSiteFile(file, initial!.etag);
      expect(await store.getBytes(bucket, key)).toMatchObject({ bytes: after, etag });
    }
  });

  it('rejects non-object JSON payloads in BackupEnvelopeCrypto.decrypt with BackupCryptoError', async () => {
    const key = 'another-valid-secret-key-at-least-16';
    for (const raw of ['null', '123', '"hello"', '[]', 'true']) {
      await expect(BackupEnvelopeCrypto.decrypt(ENCODER.encode(raw), key)).rejects.toThrow(BackupCryptoError);
    }
  });

  it('rejects invalid keepSnapshots values without deleting snapshots and deletes manifest.json first during prune', async () => {
    const srcS3Store = new MockS3Store();
    srcS3Store.put('mosetta-projects', 'projects/p1/home.json', ENCODER.encode('{"v":1}'));
    const backupS3Store = new MockS3Store();
    const srcSqld = new MockSqldServer();
    srcSqld.projects = [{ id: 'p1', subdomain: 'demo', namespace: 'demo', palettes: [] }];
    srcSqld.dumps.set('default', 'BEGIN TRANSACTION;\nCREATE TABLE projects(id TEXT);\nCOMMIT;\n');
    srcSqld.dumps.set('app-p1', 'BEGIN TRANSACTION;\nCREATE TABLE notes(id INT);\nCOMMIT;\n');

    const deletedKeys: string[] = [];
    let failDeleteKey: string | null = null;
    const trackingFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if ((init?.method ?? 'GET') === 'DELETE') {
        const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ''));
        deletedKeys.push(key);
        if (failDeleteKey && key === failDeleteKey) {
          return new Response('simulated delete failure', { status: 500 });
        }
      }
      return backupS3Store.fetch(input, init);
    };

    let tick = 1;
    const service = new InstanceBackupService({
      sourceS3: new S3BackupBucketClient({ endpoint: 'http://garage:3900', credentials: CREDS, fetch: srcS3Store.fetch }),
      sourceBuckets: ['mosetta-projects'],
      sqld: new SqldDumpClient({ url: 'http://sqld:8080', namespaceUrl: 'http://caddy:8082', namespaceMode: 'path', fetch: srcSqld.fetch }),
      backupS3: new S3BackupBucketClient({ endpoint: 'http://offsite-s3:9000', credentials: CREDS, fetch: trackingFetch }),
      backupBucket: 'offsite-backups',
      backupPrefix: 'prod',
      encryptionKey: 'super-secret-backup-key-32-bytes!',
      now: () => new Date(Date.UTC(2026, 11, 27, 0, tick++, 0)),
      idSuffix: () => 'fix1',
    });

    const run1 = await service.backup({ envText: 'A=1\n' });
    const run2 = await service.backup({ envText: 'A=1\n' });
    const run3 = await service.backup({ envText: 'A=1\n' });

    for (const bad of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(service.pruneSnapshots(bad)).rejects.toThrow(BackupConfigError);
      await expect(service.backup({ keepSnapshots: bad })).rejects.toThrow(BackupConfigError);
    }
    expect((await service.listSnapshots()).map((s) => s.snapshotId)).toEqual([run3.snapshotId, run2.snapshotId, run1.snapshotId]);
    expect(deletedKeys).toEqual([]);

    // If deleting manifest.json fails, no db/object/env keys are removed and all snapshots remain intact.
    const run1Manifest = `prod/snapshots/${run1.snapshotId}/manifest.json`;
    failDeleteKey = run1Manifest;
    await expect(service.pruneSnapshots(2)).rejects.toThrow();
    expect(deletedKeys).toEqual([run1Manifest]);
    expect((await service.verifySnapshot(run1.snapshotId)).ok).toBe(true);

    // If deletion fails mid-way after manifest.json, manifest.json was removed first so listSnapshots excludes the broken snapshot.
    deletedKeys.length = 0;
    failDeleteKey = run1.manifest.databases[0].path;
    await expect(service.pruneSnapshots(2)).rejects.toThrow();
    expect(deletedKeys[0]).toBe(run1Manifest);
    expect((await service.listSnapshots()).map((s) => s.snapshotId)).toEqual([run3.snapshotId, run2.snapshotId]);

    // Clean prune of run2 also deletes manifest.json first.
    deletedKeys.length = 0;
    failDeleteKey = null;
    expect(await service.pruneSnapshots(1)).toEqual([run2.snapshotId]);
    expect(deletedKeys[0]).toBe(`prod/snapshots/${run2.snapshotId}/manifest.json`);
    expect((await service.listSnapshots()).map((s) => s.snapshotId)).toEqual([run3.snapshotId]);
  });

  it('reports corrupt gzip and wrong encryption key in verifySnapshot and blocks partial restoreSnapshot mutations', async () => {
    const srcS3Store = new MockS3Store();
    srcS3Store.put('mosetta-projects', 'projects/p1/home.json', ENCODER.encode('{"title":"Home"}'));
    const backupS3Store = new MockS3Store();
    const srcSqld = new MockSqldServer();
    srcSqld.projects = [{ id: 'p1', subdomain: 'demo', namespace: 'demo', palettes: [] }];
    srcSqld.dumps.set('default', 'BEGIN TRANSACTION;\nCREATE TABLE projects(id TEXT);\nCOMMIT;\n');
    srcSqld.dumps.set('app-p1', 'BEGIN TRANSACTION;\nCREATE TABLE notes(id INT);\nCOMMIT;\n');

    const backupS3 = new S3BackupBucketClient({ endpoint: 'http://offsite-s3:9000', credentials: CREDS, fetch: backupS3Store.fetch });
    const goodKey = 'super-secret-backup-key-32-bytes!';
    const wrongKey = 'different-wrong-backup-key-32-bytes!';
    const backupSvc = new InstanceBackupService({
      sourceS3: new S3BackupBucketClient({ endpoint: 'http://garage:3900', credentials: CREDS, fetch: srcS3Store.fetch }),
      sourceBuckets: ['mosetta-projects'],
      sqld: new SqldDumpClient({ url: 'http://sqld:8080', namespaceUrl: 'http://caddy:8082', namespaceMode: 'path', fetch: srcSqld.fetch }),
      backupS3,
      backupBucket: 'offsite-backups',
      backupPrefix: 'prod',
      encryptionKey: goodKey,
      now: () => new Date(Date.UTC(2026, 11, 27, 1, 0, 0)),
      idSuffix: () => 'vrf1',
    });

    const snap = await backupSvc.backup({ envText: 'SECRETS_KEY=abc\n' });

    // 1) Wrong encryption key returns { ok: false, envVerified: false, errors: [...] } instead of throwing.
    const wrongKeyS3Store = new MockS3Store();
    const wrongKeySqld = new MockSqldServer();
    const wrongKeySvc = new InstanceBackupService({
      sourceS3: new S3BackupBucketClient({ endpoint: 'http://new-garage:3900', credentials: CREDS, fetch: wrongKeyS3Store.fetch }),
      sourceBuckets: ['mosetta-projects'],
      sqld: new SqldDumpClient({ url: 'http://new-sqld:8080', namespaceUrl: 'http://new-caddy:8082', namespaceMode: 'path', fetch: wrongKeySqld.fetch }),
      backupS3,
      backupBucket: 'offsite-backups',
      backupPrefix: 'prod',
      encryptionKey: wrongKey,
    });
    const wrongKeyVerify = await wrongKeySvc.verifySnapshot(snap.snapshotId);
    expect(wrongKeyVerify.ok).toBe(false);
    expect(wrongKeyVerify.envVerified).toBe(false);
    expect(wrongKeyVerify.errors.some((e) => e.includes('Failed to decrypt backup envelope'))).toBe(true);
    await expect(wrongKeySvc.restoreSnapshot(snap.snapshotId)).rejects.toThrow(BackupCryptoError);
    expect(wrongKeySqld.restored.size).toBe(0);
    expect(wrongKeyS3Store.buckets.size).toBe(0);

    // 2) Corrupting databases[1] (.sql.gz tail byte) reports an error in verifySnapshot and prevents default DB mutation on restoreSnapshot.
    const db1Path = snap.manifest.databases[1].path;
    const origDb1 = backupS3Store.get('offsite-backups', db1Path)!.bytes.slice();
    const corruptDb1 = origDb1.slice();
    corruptDb1[corruptDb1.byteLength - 1] ^= 0xff;
    backupS3Store.put('offsite-backups', db1Path, corruptDb1);

    const dbVerify = await backupSvc.verifySnapshot(snap.snapshotId);
    expect(dbVerify.ok).toBe(false);
    expect(dbVerify.envVerified).toBe(true);
    expect(dbVerify.errors.some((e) => e.includes(db1Path))).toBe(true);

    const targetS3Store = new MockS3Store();
    const targetSqld = new MockSqldServer();
    const restoreSvc = new InstanceBackupService({
      sourceS3: new S3BackupBucketClient({ endpoint: 'http://new-garage:3900', credentials: CREDS, fetch: targetS3Store.fetch }),
      sourceBuckets: ['mosetta-projects'],
      sqld: new SqldDumpClient({ url: 'http://new-sqld:8080', namespaceUrl: 'http://new-caddy:8082', namespaceMode: 'path', fetch: targetSqld.fetch }),
      backupS3,
      backupBucket: 'offsite-backups',
      backupPrefix: 'prod',
      encryptionKey: goodKey,
    });
    await expect(restoreSvc.restoreSnapshot(snap.snapshotId)).rejects.toThrow(BackupIntegrityError);
    expect(targetSqld.restored.size).toBe(0);
    expect(targetS3Store.buckets.size).toBe(0);

    // 3) Restore valid DB1 and corrupt an object blob: restoreSnapshot must fail before touching default or app-p1 DBs.
    backupS3Store.put('offsite-backups', db1Path, origDb1);
    const objKey = `prod/snapshots/${snap.snapshotId}/objects/${snap.manifest.objects[0].sha256}`;
    backupS3Store.put('offsite-backups', objKey, ENCODER.encode('tampered-blob-bytes'));
    await expect(restoreSvc.restoreSnapshot(snap.snapshotId)).rejects.toThrow(BackupIntegrityError);
    expect(targetSqld.restored.size).toBe(0);
    expect(targetS3Store.buckets.size).toBe(0);
  });

  it('exposes edge-safe runtime subpath without CLI helpers', () => {
    expect(backupRuntime.InstanceBackupService).toBe(InstanceBackupService);
    expect(backupRuntime.SitePortabilityService).toBe(SitePortabilityService);
    expect(backupRuntime.S3BackupBucketClient).toBe(S3BackupBucketClient);
    expect(backupRuntime.SqldDumpClient).toBe(SqldDumpClient);
    expect(backupRuntime.BackupEnvelopeCrypto).toBe(BackupEnvelopeCrypto);
    expect(backupRuntime.pruneOrphanBlobs).toBe(pruneOrphanBlobs);
    expect('runBackupCli' in backupRuntime).toBe(false);
    expect('parseCliArgs' in backupRuntime).toBe(false);
  });
});
