import { initializeBindingClock, ReleaseBindingInventory } from './releaseBindingInventory';
import { parseSiteManifest } from '@mosetta/content/manifest';
import { S3Client } from '@mosetta/s3-media';
import { mutableObjectResponse, SqlMutableObjects } from '@mosetta/sqlite-http/mutableObjects';
import type { IMutableObject, TReadLegacyObject } from '@mosetta/sqlite-http/mutableObjects';
import { safeStoreKey, verifyRequest } from '@mosetta/stores';
import { declareAtomicReleaseStore, RELEASE_STORE_CONTRACT_KEY } from '@mosetta/stores/release-contract';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { VpsConfigError, VpsStorageError } from './errors';
import { isCodePointer, isContentPointer, isPrivateCodePointer, isReleaseBinding } from './mutableObjectKeys.mjs';
import type { IVpsResolvedConfig } from './vpsTypes';

const JSON_TYPE = 'application/json; charset=utf-8';
const READ_METHODS = new Set(['GET', 'HEAD']);
const PROJECT_INDEX = /^projects\/[a-z0-9][a-z0-9-]*\/index\.json$/;

const unavailable = (): Response => new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });

interface INetwork {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly indexDatabase?: () => ISqlDatabase | undefined;
}

function manifestVersionOf(object: IMutableObject): { revision: number; generation: string } | null {
  if (!object.body) return null;
  try {
    const manifest = parseSiteManifest(JSON.parse(new TextDecoder().decode(object.body)));
    return manifest ? { revision: manifest.revision, generation: manifest.generation } : null;
  } catch {
    // fallback: rebuild a malformed legacy manifest from the authoritative SQL state
    return null;
  }
}

function isManaged(cfg: IVpsResolvedConfig, bucket: string, key: string): boolean {
  if (bucket === cfg.codeBucket) return isCodePointer(key) || isReleaseBinding(key);
  if (bucket === cfg.codePrivateBucket) return isPrivateCodePointer(key) || isReleaseBinding(key);
  return bucket === cfg.projectsBucket && isContentPointer(key);
}

function matchTarget(url: URL, endpoint: string): [bucket: string, key: string] | null {
  if (!endpoint) return null;
  const origin = new URL(endpoint);
  const prefix = origin.pathname.replace(/\/+$/, '') + '/';
  if (url.origin !== origin.origin || !url.pathname.startsWith(prefix)) return null;
  try {
    const [bucket, ...parts] = url.pathname.slice(prefix.length).split('/').map(decodeURIComponent);
    if (!bucket || parts.some((part) => part.includes('/'))) return null;
    return [bucket, safeStoreKey(parts.join('/'))];
  } catch {
    // safe: only canonical object keys are eligible for the SQL store
    return null;
  }
}

/** Joins VPS' trusted store transport and public code reader to the same primary database. */
export class VpsMutableObjects {
  static readonly indexLookup = `SELECT CASE WHEN etag IS NOT NULL AND (? OR etag IN (SELECT value FROM json_each(?)))
                  THEN NULL ELSE body END AS body, body IS NOT NULL AS present,
             etag, content_type AS contentType, cache_control AS cacheControl
      FROM vps_mutable_objects WHERE bucket = ? AND object_key = ?`;

  static readonly manifestLookup = `SELECT o.body, o.etag, o.content_type AS contentType, o.cache_control AS cacheControl,
              p.id AS projectId, h.revision AS headRevision, h.generation AS headGeneration
       FROM (SELECT 1) AS _one
       LEFT JOIN vps_mutable_objects o ON o.bucket = ? AND o.object_key = ?
       LEFT JOIN projects p ON p.id = ? AND p.storage_prefix = ? AND COALESCE(p.storage_bucket, ?) = ? AND p.ready = 1 AND p.status = 'active'
       LEFT JOIN project_content_heads h ON h.project_id = p.id`;

  private clock?: Promise<void>;

  private readonly raw: S3Client;

  private readonly objects: SqlMutableObjects;

  private readonly manifests: SqlContentManifest;

  constructor(
    private readonly cfg: IVpsResolvedConfig,
    private readonly db: ISqlDatabase,
    private readonly network: INetwork,
  ) {
    if (!cfg.s3Credentials || !cfg.s3InternalEndpoint) throw new VpsConfigError('SQL mutable objects require VPS object storage credentials');
    this.raw = new S3Client({
      internalEndpoint: cfg.s3InternalEndpoint, credentials: cfg.s3Credentials, region: cfg.s3Region,
      fetch: network.fetch, now: network.now,
    });
    this.objects = new SqlMutableObjects(db);
    this.manifests = new SqlContentManifest(db);
  }

  static configured(cfg: IVpsResolvedConfig, db: ISqlDatabase | null, network: INetwork): VpsMutableObjects | undefined {
    if (cfg.env.S3_MUTABLE_OBJECTS_SQL !== '1') return undefined;
    if (!db) throw new VpsConfigError('SQL mutable objects require a primary registry connection');
    return new VpsMutableObjects(cfg, db, network);
  }

  async ready(): Promise<void> {
    await this.objects.ready();
    this.clock ??= initializeBindingClock(this.db).catch((error) => {
      this.clock = undefined;
      throw error;
    });
    await this.clock;
    await this.db.prepare('SELECT 1 FROM vps_mutable_objects LIMIT 1').first();
  }

  readonly bindingInventory = (): Promise<ReleaseBindingInventory> => ReleaseBindingInventory.read(this.db, this.cfg);

  /** SQL pointers can shadow legacy bucket objects and are invisible to S3 listings. */
  async purgeRetiredProject(projectId: string, purgeCode: () => Promise<void>): Promise<void> {
    await (this.clock ?? this.ready());
    const project = await this.db.prepare(
      `SELECT p.subdomain, p.storage_prefix FROM projects p
       JOIN project_retirements r ON r.project_id = p.id AND r.subdomain = p.subdomain
       WHERE p.id = ? AND p.status IN ('deleting', 'deleted') AND p.mode = 'shared'`,
    ).bind(projectId).first<{ subdomain: string; storage_prefix: string }>();
    if (!project || !/^[a-z0-9][a-z0-9-]*$/.test(project.subdomain)) throw new VpsStorageError('Missing retired project');
    const pattern = `projects/${project.subdomain}/*`;
    const targets = [this.cfg.codeBucket, this.cfg.codePrivateBucket, pattern];
    const code = 'bucket IN (?, ?) AND object_key GLOB ?';
    if (this.cfg.env.VPS_SUPERVISOR_TOKEN) {
      // Stop queued projections before erasing the backing copies. A live PUT must finish first.
      await this.db.prepare(`DELETE FROM vps_code_outbox WHERE ${code}
        AND (lease_id IS NULL OR next_attempt_ms <= (julianday('now') - 2440587.5) * 86400000)`).bind(...targets).run();
      if (await this.db.prepare(`SELECT 1 FROM vps_code_outbox WHERE ${code} LIMIT 1`).bind(...targets).first()) {
        throw new VpsStorageError('Code pointer projection still in flight', { retryable: true });
      }
    }
    await purgeCode();
    await this.db.batch([
      this.db.prepare(`DELETE FROM vps_binding_clock WHERE ${code}`).bind(...targets),
      this.db.prepare(`DELETE FROM vps_mutable_objects WHERE ${code}`).bind(...targets),
      this.db.prepare('DELETE FROM vps_mutable_objects WHERE bucket = ? AND object_key = ?')
        .bind(this.cfg.projectsBucket, project.storage_prefix + 'manifest.json'),
    ]);
  }

  publicIndex(key: string, request: Request, legacy: TReadLegacyObject): Promise<Response> | null {
    if (!isCodePointer(key) || !READ_METHODS.has(request.method)) return null;
    if (request.method === 'GET' && PROJECT_INDEX.test(key)) {
      return this.readIndex(request, this.cfg.codeBucket, key, legacy).catch(() => unavailable());
    }
    return this.objects.read(this.cfg.codeBucket, key, legacy)
      .then((object) => mutableObjectResponse(object, request))
      .catch(() => unavailable());
  }

  /** Keep validators and bytes in one snapshot. Only the initial lookup can borrow the request's connection. */
  private async readIndex(...[request, bucket, key, legacy]: [Request, string, string, TReadLegacyObject]): Promise<Response> {
    await this.objects.ready();
    const db = this.network.indexDatabase?.() ?? this.db;
    const condition = request.headers.get('if-none-match');
    const tags = condition?.split(',').map((value) => value.trim().replace(/^W\//, '')) ?? [];
    const row = await db.prepare(VpsMutableObjects.indexLookup)
      .bind(Number(condition === '*'), JSON.stringify(tags), bucket, key).first<IMutableObject & { present: number }>();
    // An omitted body is distinct from a tombstone. Preserve If-Match precedence and the usual headers.
    if (row) {
      if (!row.present || row.body !== null) return mutableObjectResponse(row, request);
      const validated = mutableObjectResponse({ ...row, body: new Uint8Array() }, request);
      if (validated.status === 304 || validated.status === 412) return validated;
    }
    // On a missing row or changed validator, read actual bytes through the normal primary/legacy path.
    return mutableObjectResponse(await this.objects.read(bucket, key, legacy), request);
  }

  async tryFetch(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    const target = matchTarget(url, this.cfg.s3ProviderEndpoint) ?? matchTarget(url, this.cfg.s3InternalEndpoint)
      ?? matchTarget(url, this.cfg.s3PublicEndpoint);
    if (!target || !isManaged(this.cfg, ...target)) return null;
    if (url.search || req.headers.has('x-amz-copy-source') || !['GET', 'HEAD', 'PUT', 'DELETE'].includes(req.method)) {
      return new Response(null, { status: 405 });
    }

    // SQL objects have no public write endpoint. Preserve the signed host transport's credential check.
    const writer = this.cfg.s3Credentials!;
    try {
      const verified = await verifyRequest(req, (id) => id === writer.accessKeyId ? writer.secretAccessKey : null, new Date(this.network.now()));
      if (!verified) return new Response(null, { status: 403 });
      return await this.respond(req, ...target);
    } catch {
      // safe: an unsuccessful primary operation never redirects to a legacy writer
      return unavailable();
    }
  }

  private async respond(req: Request, bucket: string, key: string): Promise<Response> {
    const legacy = () => this.raw.get(bucket, key);
    if (READ_METHODS.has(req.method)) {
      if (bucket === this.cfg.codePrivateBucket && req.method === 'GET' && PROJECT_INDEX.test(key)) {
        return this.readIndex(req, bucket, key, legacy);
      }
      const object = bucket === this.cfg.projectsBucket
        ? await this.readManifest(bucket, key, legacy)
        : await this.objects.read(bucket, key, legacy);
      const response = mutableObjectResponse(object, req);
      const relative = key.split('/').slice(2).join('/');
      return relative === RELEASE_STORE_CONTRACT_KEY ? declareAtomicReleaseStore(response) : response;
    }
    const written = await this.objects.write(bucket, key, {
      body: req.method === 'PUT' ? new Uint8Array(await req.arrayBuffer()) : null,
      ifMatch: req.headers.get('if-match'),
      ifNoneMatch: req.headers.get('if-none-match'),
      contentType: req.headers.get('content-type'),
      cacheControl: req.headers.get('cache-control'),
    }, legacy);
    if (!written) return new Response(null, { status: 412 });
    return new Response(null, written.etag ? { status: 200, headers: { etag: written.etag } } : { status: 204 });
  }

  /** Single-query fast path for reading a synced manifest + project head on one SQLite round-trip. */
  private async readManifestFast(bucket: string, key: string): Promise<{
    readonly object: IMutableObject | null;
    readonly projectId: string | null;
    readonly head: { readonly revision: number; readonly generation: string } | null;
  }> {
    await this.objects.ready();
    const row = await this.db.prepare(VpsMutableObjects.manifestLookup)
      .bind(bucket, key, key.split('/')[1], key.slice(0, -'manifest.json'.length), this.cfg.projectsBucket, bucket).first<{
      body: Uint8Array | ArrayBuffer | null;
      etag: string | null;
      contentType: string | null;
      cacheControl: string | null;
      projectId: string | null;
      headRevision: number | null;
      headGeneration: string | null;
    }>();
    if (!row) return { object: null, projectId: null, head: null };
    const body: Uint8Array<ArrayBuffer> | null = row.body instanceof Uint8Array
      ? new Uint8Array(row.body)
      : row.body
        ? new Uint8Array(row.body)
        : null;
    const object = row.etag !== null || body !== null
      ? { body, etag: row.etag, contentType: row.contentType, cacheControl: row.cacheControl }
      : null;
    const head = row.projectId && row.headRevision !== null && row.headGeneration !== null
      ? { revision: row.headRevision, generation: row.headGeneration }
      : null;
    return { object, projectId: row.projectId, head };
  }

  private static isSynced(object: IMutableObject, head: { readonly revision: number; readonly generation: string }): boolean {
    const old = manifestVersionOf(object);
    return old?.revision === head.revision && old.generation === head.generation;
  }

  private async repairManifestLoop(
    bucket: string,
    key: string,
    state: {
      readonly projectId: string;
      readonly initialObject: IMutableObject;
      readonly initialHead: { readonly revision: number; readonly generation: string } | null;
      readonly legacy: TReadLegacyObject;
    },
  ): Promise<IMutableObject> {
    let current = state.initialObject;
    for (let attempt = 0; attempt < 3; attempt++) {
      const head = attempt === 0 && state.initialHead ? state.initialHead : await this.manifests.readHead(state.projectId);
      if (!head || VpsMutableObjects.isSynced(current, head)) return current;
      const old = manifestVersionOf(current);
      const desired = await this.manifests.buildManifest(state.projectId);
      // A newer SQL snapshot may have committed between reading the head and assembling the contents.
      if (old && old.revision > desired.revision) throw new VpsStorageError('Mutable manifest is ahead of the primary registry');
      const repaired = await this.objects.write(bucket, key, {
        body: new TextEncoder().encode(JSON.stringify(desired)),
        ifMatch: current.etag,
        ifNoneMatch: current.etag === null ? '*' : null,
        contentType: JSON_TYPE,
        cacheControl: 'no-cache',
      }, state.legacy);
      if (repaired) {
        await this.manifests.markManifestSynced(state.projectId, desired.revision, repaired.etag);
        return repaired;
      }
      current = await this.objects.read(bucket, key, state.legacy);
    }
    throw new VpsStorageError('Unable to synchronize the mutable manifest');
  }

  /** Finishes a SQL-accepted publication whose publisher disconnected before syncing its object. */
  private async readManifest(bucket: string, key: string, legacy: TReadLegacyObject): Promise<IMutableObject> {
    const fast = await this.readManifestFast(bucket, key);
    if (fast.object && (!fast.projectId || !fast.head || VpsMutableObjects.isSynced(fast.object, fast.head))) {
      return fast.object;
    }
    const current = fast.object ?? await this.objects.read(bucket, key, legacy);
    if (!fast.projectId) return current;
    return this.repairManifestLoop(bucket, key, {
      projectId: fast.projectId,
      initialObject: current,
      initialHead: fast.head,
      legacy,
    });
  }
}
