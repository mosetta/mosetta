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

const unavailable = (): Response => new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });

interface INetwork {
  readonly fetch: typeof fetch;
  readonly now: () => number;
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
    await this.db.prepare('SELECT 1 FROM vps_mutable_objects LIMIT 1').first();
  }

  publicIndex(key: string, request: Request, legacy: TReadLegacyObject): Promise<Response> | null {
    if (!isCodePointer(key) || !READ_METHODS.has(request.method)) return null;
    return this.objects.read(this.cfg.codeBucket, key, legacy)
      .then((object) => mutableObjectResponse(object, request))
      .catch(() => unavailable());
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

  /** Finishes a SQL-accepted publication whose publisher disconnected before syncing its object. */
  private async readManifest(bucket: string, key: string, legacy: TReadLegacyObject): Promise<IMutableObject> {
    const project = await this.db.prepare(`SELECT p.id FROM projects p JOIN project_content_heads h ON h.project_id=p.id
      WHERE p.id=? AND p.storage_prefix=? AND COALESCE(p.storage_bucket,?)=? AND p.ready=1 AND p.status='active'`)
      .bind(key.split('/')[1], key.slice(0, -'manifest.json'.length), this.cfg.projectsBucket, bucket).first<{ id: string }>();
    let current = await this.objects.read(bucket, key, legacy);
    if (!project) return current;
    for (let attempt = 0; attempt < 3; attempt++) {
      const head = await this.manifests.readHead(project.id);
      if (!head) return current;
      const old = manifestVersionOf(current);
      if (old?.revision === head.revision && old.generation === head.generation) return current;
      const desired = await this.manifests.buildManifest(project.id);
      // A newer SQL snapshot may have committed between reading the head and assembling the contents.
      if (old && old.revision > desired.revision) throw new VpsStorageError('Mutable manifest is ahead of the primary registry');
      const repaired = await this.objects.write(bucket, key, {
        body: new TextEncoder().encode(JSON.stringify(desired)),
        ifMatch: current.etag,
        ifNoneMatch: current.etag === null ? '*' : null,
        contentType: JSON_TYPE,
        cacheControl: 'no-cache',
      }, legacy);
      if (repaired) {
        await this.manifests.markManifestSynced(project.id, desired.revision, repaired.etag);
        return repaired;
      }
      current = await this.objects.read(bucket, key, legacy);
    }
    throw new VpsStorageError('Unable to synchronize the mutable manifest');
  }
}
