import crypto from 'node:crypto';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { DockerLab } from '../lib/dockerHarness.mjs';
import { MetricsCollector } from '../lib/metrics.mjs';
import { loadWorkspaceDbModules } from '../lib/workspaceLoader.mjs';

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Minimal local HTTP S3 server implementing the subset used by `@mosetta/backup`
 * (ListObjectsV2 with delimiter/continuation, GET, PUT, CopyObject, DELETE).
 */
async function startLocalS3Server() {
  const buckets = new Map();
  const ensureBucket = (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    return buckets.get(name);
  };
  for (const name of ['mosetta-projects', 'mosetta-code', 'mosetta-code-private', 'mosetta-cdn', 'mosetta-backups']) {
    ensureBucket(name);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    const segments = url.pathname.replace(/^\/+/, '').split('/');
    const bucket = decodeURIComponent(segments[0] ?? '');
    const key = segments.slice(1).map((s) => decodeURIComponent(s)).join('/');

    if (method === 'GET' && url.searchParams.get('list-type') === '2') {
      const map = buckets.get(bucket);
      if (!map) {
        res.writeHead(404);
        res.end('NoSuchBucket');
        return;
      }
      const prefix = url.searchParams.get('prefix') ?? '';
      const delimiter = url.searchParams.get('delimiter') ?? '';
      const matching = [...map.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      if (delimiter === '/') {
        const folders = [...new Set(matching.flatMap(([k]) => {
          const idx = k.indexOf('/', prefix.length);
          return idx < 0 ? [] : [k.slice(0, idx + 1)];
        }))];
        const xml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<ListBucketResult>',
          '<IsTruncated>false</IsTruncated>',
          ...folders.map((f) => `<CommonPrefixes><Prefix>${escapeXml(f)}</Prefix></CommonPrefixes>`),
          '</ListBucketResult>',
        ].join('');
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(xml);
        return;
      }
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<ListBucketResult>',
        '<IsTruncated>false</IsTruncated>',
        ...matching.map(
          ([k, v]) => `<Contents><Key>${escapeXml(k)}</Key><Size>${v.bytes.byteLength}</Size><ETag>${v.etag}</ETag></Contents>`,
        ),
        '</ListBucketResult>',
      ].join('');
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(xml);
      return;
    }

    if (method === 'GET') {
      const item = buckets.get(bucket)?.get(key);
      if (!item) {
        res.writeHead(404);
        res.end('NoSuchKey');
        return;
      }
      res.writeHead(200, { 'content-type': item.contentType, etag: item.etag });
      res.end(item.bytes);
      return;
    }

    if (method === 'PUT') {
      const copySource = req.headers['x-amz-copy-source'];
      if (typeof copySource === 'string' && copySource) {
        const [fromBucket, ...rest] = copySource.replace(/^\/+/, '').split('/').map(decodeURIComponent);
        const src = buckets.get(fromBucket)?.get(rest.join('/'));
        if (!src) {
          res.writeHead(404);
          res.end('NoSuchKey');
          return;
        }
        ensureBucket(bucket).set(key, { ...src, bytes: Buffer.from(src.bytes) });
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<CopyObjectResult><ETag>${src.etag}</ETag></CopyObjectResult>`);
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const etag = `"${crypto.createHash('md5').update(bytes).digest('hex')}"`;
      ensureBucket(bucket).set(key, {
        bytes,
        etag,
        contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
      });
      res.writeHead(200, { etag });
      res.end();
      return;
    }

    if (method === 'DELETE') {
      buckets.get(bucket)?.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    endpoint: `http://127.0.0.1:${port}/`,
    putRaw: (bucket, key, bytes, contentType = 'application/octet-stream') => {
      const buf = Buffer.from(bytes);
      const etag = `"${crypto.createHash('md5').update(buf).digest('hex')}"`;
      ensureBucket(bucket).set(key, { bytes: buf, etag, contentType });
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

/**
 * Scenario 4 (Isolated Docker): Runs the production `@mosetta/backup` cycle (`InstanceBackupService`)
 * while continuous concurrent writers hammer `default` registry + 5 project DBs (`app-*` + `internal-*`).
 * Restores the snapshot onto a fresh `sqld` container and verifies `PRAGMA integrity_check`,
 * `PRAGMA foreign_key_check`, and cross-DB referential integrity between registry and project namespaces.
 */
export async function runScenario4BackupUnderLoad({ projectCount = 5 } = {}) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const lab = new DockerLab('s4-backup');
  const s3 = await startLocalS3Server();
  const {
    HranaNamespacePool,
    HranaPipelineClient,
    HranaSqlDatabase,
    InstanceBackupService,
    S3BackupBucketClient,
    SqldDumpClient,
    SqlMigrationRunner,
    REGISTRY_MIGRATIONS,
  } = await loadWorkspaceDbModules();

  const metricsRegistryWriters = new MetricsCollector('docker.s4_registry_writes_during_backup');
  const metricsProjectWriters = new MetricsCollector('docker.s4_project_writes_during_backup');
  const findings = [];
  let backupSummary = null;
  let verifySummary = null;
  let restoreSummary = null;
  let integrityReport = null;
  let scenarioError = null;

  try {
    await lab.init();
    const sourceSqld = await lab.startSqldNode({ name: 'sqld-source', role: 'primary', maxActiveNamespaces: 64 });
    const restoreSqld = await lab.startSqldNode({ name: 'sqld-restore', role: 'primary', maxActiveNamespaces: 64 });

    const sourceRegistry = new HranaSqlDatabase({ url: sourceSqld.httpUrl });
    await SqlMigrationRunner.apply(sourceRegistry, REGISTRY_MIGRATIONS);

    const sourcePool = new HranaNamespacePool({
      baseUrl: sourceSqld.httpUrl,
      namespaceBaseUrl: sourceSqld.namespaceUrl,
      namespaceMode: 'path',
      adminUrl: sourceSqld.adminUrl,
    });

    const ownerId = 'usr-stress-owner';
    const nowIso = new Date().toISOString();
    const nowSec = Math.floor(Date.now() / 1000);
    await sourceRegistry
      .prepare("INSERT INTO users (id, via, login, created_at) VALUES (?, 'oidc', 'stress-owner', ?)")
      .bind(ownerId, nowIso)
      .run();
    await sourceRegistry
      .prepare("INSERT INTO identity_sessions (id, person_id, kind, label, created_at, expires_at) VALUES (?, ?, 'session', 'pre-backup-session', ?, ?)")
      .bind('sess-pre-backup', ownerId, nowSec, nowSec + 3600)
      .run();

    const projects = [];
    for (let i = 1; i <= projectCount; i += 1) {
      const id = `proj-bk-${i}`;
      const subdomain = `bk-site-${i}`;
      projects.push({ id, subdomain });

      await sourceRegistry
        .prepare(
          "INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready) VALUES (?, ?, 'active', 'shared', ?, ?, ?, 1)",
        )
        .bind(id, subdomain, `projects/${subdomain}/`, nowIso, subdomain)
        .run();

      await sourceRegistry
        .prepare("INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) VALUES (?, 'common', 'Common', 'common', '', 1, ?)")
        .bind(id, nowIso)
        .run();

      // Seed both app-<id> and internal-<id> namespaces matching InstanceBackupService conventions
      for (const prefix of ['app-', 'internal-']) {
        const ns = `${prefix}${id}`;
        await sourcePool.provision(ns);
        const db = sourcePool.sqlFor(ns);
        await db.batch([
          db.prepare('CREATE TABLE IF NOT EXISTS project_meta (project_id TEXT PRIMARY KEY, subdomain TEXT NOT NULL, updated_seq INTEGER NOT NULL)'),
          db.prepare('CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES project_meta(project_id), seq INTEGER NOT NULL, payload TEXT NOT NULL)'),
          db.prepare('INSERT INTO project_meta (project_id, subdomain, updated_seq) VALUES (?, ?, 0)').bind(id, subdomain),
          db.prepare('INSERT INTO records (project_id, seq, payload) VALUES (?, 0, ?)').bind(id, `seed-${ns}`),
        ]);
      }

      // Seed sample object in S3 bucket
      s3.putRaw('mosetta-projects', `projects/${subdomain}/manifest.json`, JSON.stringify({ projectId: id, subdomain, version: 1 }), 'application/json');
    }

    // Start continuous parallel writes to registry + all 5 project DBs (app-* & internal-*)
    let stopWriters = false;
    let registrySeq = 1;
    const projectSeqs = new Map(projects.map((p) => [p.id, 1]));

    const registryWriterLoop = async (workerIdx) => {
      while (!stopWriters) {
        const seq = registrySeq++;
        const targetProj = projects[seq % projects.length];
        const wStart = performance.now();
        try {
          await sourceRegistry
            .prepare("UPDATE project_scopes SET revision = revision + 1, description = ? WHERE project_id = ? AND id = 'common'")
            .bind(`seq-${seq}`, targetProj.id)
            .run();
          metricsRegistryWriters.record({ durationMs: performance.now() - wStart, status: 200 });
        } catch (error) {
          metricsRegistryWriters.record({
            durationMs: performance.now() - wStart,
            status: 500,
            errorText: `[w${workerIdx}] ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        await sleep(10);
      }
    };

    const projectWriterLoop = async (proj) => {
      const appDb = sourcePool.sqlFor(`app-${proj.id}`);
      const internalDb = sourcePool.sqlFor(`internal-${proj.id}`);
      while (!stopWriters) {
        const seq = projectSeqs.get(proj.id) ?? 1;
        projectSeqs.set(proj.id, seq + 1);
        for (const [label, db] of [['app', appDb], ['internal', internalDb]]) {
          const wStart = performance.now();
          try {
            await db.batch([
              db.prepare('UPDATE project_meta SET updated_seq = ? WHERE project_id = ?').bind(seq, proj.id),
              db.prepare('INSERT INTO records (project_id, seq, payload) VALUES (?, ?, ?)').bind(proj.id, seq, `${label}-seq-${seq}`),
            ]);
            metricsProjectWriters.record({ durationMs: performance.now() - wStart, status: 200 });
          } catch (error) {
            metricsProjectWriters.record({
              durationMs: performance.now() - wStart,
              status: 500,
              errorText: `[${label}-${proj.id}] ${error instanceof Error ? error.message : String(error)}`,
            });
          }
        }
        await sleep(12);
      }
    };

    const writerPromises = [
      registryWriterLoop(1),
      registryWriterLoop(2),
      ...projects.map((proj) => projectWriterLoop(proj)),
    ];

    // Let writes warm up briefly before starting the backup
    await sleep(400);

    const creds = { accessKeyId: 'stress-key', secretAccessKey: 'stress-secret' };
    const sourceS3Client = new S3BackupBucketClient({ endpoint: s3.endpoint, region: 'auto', credentials: creds });
    const backupS3Client = new S3BackupBucketClient({ endpoint: s3.endpoint, region: 'auto', credentials: creds });
    const sourceDumpClient = new SqldDumpClient({
      url: sourceSqld.httpUrl,
      namespaceUrl: sourceSqld.namespaceUrl,
      namespaceMode: 'path',
      adminUrl: sourceSqld.adminUrl,
    });
    const backupService = new InstanceBackupService({
      sourceS3: sourceS3Client,
      sourceBuckets: ['mosetta-projects', 'mosetta-code', 'mosetta-code-private', 'mosetta-cdn'],
      sqld: sourceDumpClient,
      backupS3: backupS3Client,
      backupBucket: 'mosetta-backups',
      backupPrefix: 'stress/',
      nodeId: 'docker-stress-source',
    });

    // Execute backup WHILE continuous writes are hammering all databases
    const bkStart = performance.now();
    const bkResult = await backupService.backup({ keepSnapshots: 5 });
    const backupDurationMs = Math.round(performance.now() - bkStart);

    // Keep writers hammering briefly after backup finishes, then stop cleanly
    await sleep(250);
    stopWriters = true;
    await Promise.all(writerPromises);

    backupSummary = {
      snapshotId: bkResult.snapshotId,
      durationMs: backupDurationMs,
      databasesBackedUp: bkResult.manifest.databases.map((d) => ({
        namespace: d.namespace,
        rawBytes: d.rawBytes,
        compressedBytes: d.compressedBytes,
      })),
      objectsBackedUp: bkResult.manifest.objects.length,
    };

    // Verify snapshot checksums
    const verifyRes = await backupService.verifySnapshot(bkResult.snapshotId);
    verifySummary = verifyRes;
    if (!verifyRes.ok) {
      findings.push(`Backup verifySnapshot failed: ${verifyRes.errors.join('; ')}`);
    }

    // Restore snapshot onto completely clean `sqld-restore`
    const restoreDumpClient = new SqldDumpClient({
      url: restoreSqld.httpUrl,
      namespaceUrl: restoreSqld.namespaceUrl,
      namespaceMode: 'path',
      adminUrl: restoreSqld.adminUrl,
    });
    const restoreService = new InstanceBackupService({
      sourceS3: sourceS3Client,
      sourceBuckets: ['mosetta-projects', 'mosetta-code', 'mosetta-code-private', 'mosetta-cdn'],
      sqld: restoreDumpClient,
      backupS3: backupS3Client,
      backupBucket: 'mosetta-backups',
      backupPrefix: 'stress/',
    });

    const restStart = performance.now();
    const restResult = await restoreService.restoreSnapshot(bkResult.snapshotId, {
      restoreDatabases: true,
      restoreBuckets: false,
    });
    restoreSummary = {
      snapshotId: restResult.snapshotId,
      durationMs: Math.round(performance.now() - restStart),
      databasesRestored: restResult.databasesRestored,
    };

    // Verify PRAGMA integrity_check, PRAGMA foreign_key_check, and cross-DB referential integrity on sqld-restore
    const restoreRegistry = new HranaSqlDatabase({ url: restoreSqld.httpUrl });
    const defaultClient = new HranaPipelineClient({ url: restoreSqld.httpUrl });
    const defaultIntegrity = (await defaultClient.executeOne('PRAGMA integrity_check', [])).rows[0]?.[0];
    const defaultFkViolations = (await defaultClient.executeOne('PRAGMA foreign_key_check', [])).rows.length;

    const restoredProjects = (await restoreRegistry
      .prepare("SELECT p.id, p.subdomain, s.revision, p.status FROM projects p JOIN project_scopes s ON s.project_id = p.id AND s.id = 'common' ORDER BY p.id")
      .all()).results;
    const unrevokedSessions = Number(
      (await defaultClient.executeOne('SELECT COUNT(*) FROM identity_sessions WHERE revoked_at IS NULL', [])).rows[0]?.[0] ?? 0,
    );
    if (unrevokedSessions > 0) {
      findings.push(`Restored registry still has ${unrevokedSessions} unrevoked pre-backup identity_sessions`);
    }

    const namespaceChecks = [];
    for (const row of restoredProjects) {
      for (const prefix of ['app-', 'internal-']) {
        const ns = `${prefix}${row.id}`;
        const nsClient = new HranaPipelineClient({
          url: restoreSqld.namespaceUrl,
          namespace: ns,
          namespaceMode: 'path',
        });
        const integrity = (await nsClient.executeOne('PRAGMA integrity_check', [])).rows[0]?.[0];
        const fkViolations = (await nsClient.executeOne('PRAGMA foreign_key_check', [])).rows.length;
        const metaRow = (await nsClient.executeOne('SELECT project_id, subdomain, updated_seq FROM project_meta', [])).rows[0];
        const countRow = (await nsClient.executeOne('SELECT COUNT(*), MAX(seq) FROM records WHERE project_id = ?', [row.id])).rows[0];
        const orphanCount = (await nsClient.executeOne('SELECT COUNT(*) FROM records WHERE project_id != ?', [row.id])).rows[0]?.[0];

        const nsOk = integrity === 'ok'
          && fkViolations === 0
          && metaRow?.[0] === row.id
          && metaRow?.[1] === row.subdomain
          && Number(orphanCount) === 0;

        namespaceChecks.push({
          namespace: ns,
          integrity,
          fkViolations,
          projectIdMatchesRegistry: metaRow?.[0] === row.id,
          updatedSeq: Number(metaRow?.[2] ?? 0),
          recordCount: Number(countRow?.[0] ?? 0),
          maxRecordSeq: Number(countRow?.[1] ?? 0),
          orphanRows: Number(orphanCount ?? 0),
          ok: nsOk,
        });
        if (!nsOk) {
          findings.push(`Restored namespace ${ns} failed integrity/referential check`);
        }
      }
    }

    if (defaultIntegrity !== 'ok') findings.push(`Restored default registry integrity_check=${String(defaultIntegrity)}`);
    if (defaultFkViolations > 0) findings.push(`Restored default registry has ${defaultFkViolations} FK violations`);
    if (restoredProjects.length !== projectCount) {
      findings.push(`Expected ${projectCount} restored projects in registry, got ${restoredProjects.length}`);
    }

    integrityReport = {
      defaultIntegrity,
      defaultFkViolations,
      restoredProjectCount: restoredProjects.length,
      restoredProjects,
      namespaceChecks,
    };
  } catch (error) {
    scenarioError = error instanceof Error ? error.message : String(error);
  } finally {
    await s3.close();
    await lab.teardown();
  }

  const summaries = [metricsRegistryWriters.summarize(), metricsProjectWriters.summarize()];
  for (const s of summaries) {
    if ((s.flagCounts.SQLITE_BUSY ?? 0) > 0) {
      findings.push(`${s.name}: SQLITE_BUSY encountered during live backup (${s.flagCounts.SQLITE_BUSY}/${s.total})`);
    }
    const errs = s.counts['5xx'] + s.counts.network;
    if (errs > 0) {
      findings.push(`${s.name}: ${errs}/${s.total} write errors during backup`);
    }
  }

  return {
    scenario: 'scenario-4-backup-under-load',
    target: 'docker',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    config: { projectCount },
    status: scenarioError ? 'error' : findings.length ? 'findings' : 'pass',
    error: scenarioError,
    backupSummary,
    verifySummary,
    restoreSummary,
    integrityReport,
    metrics: summaries,
    findings,
  };
}
