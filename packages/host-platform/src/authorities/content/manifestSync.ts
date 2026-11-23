import { contentBlobOf, MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { CONFIG_PATH, GONE_PREFIX, ICON_PATH, parseGoneKey } from '@mosetta/content/paths';
import { parseContentPath } from '@mosetta/content/policy';
import { rootsEntryOf } from '@mosetta/content/roots';
import { siteIconPointerOf } from '@mosetta/content/siteIcon';
import { IdentityError } from '@mosetta/identity';
import type { IPutMeta, IStoreCapability } from '@mosetta/stores';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const MANIFEST_SYNC_ATTEMPTS = 3;

export interface IUploadedImmutableBlob {
  readonly key: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

/**
 * Upload a JSON value as an immutable content-addressed `blobs/<sha256>.json` object.
 * Uses `If-None-Match: *` and treats `412` as idempotent success because the key is the SHA-256 of the exact bytes.
 */
export async function putImmutableBlob(store: IStoreCapability, value: unknown): Promise<IUploadedImmutableBlob> {
  const blob = contentBlobOf(value);
  const res = await store.put(blob.key, blob.bytes, {
    contentType: JSON_CONTENT_TYPE,
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
  });
  await res.arrayBuffer();
  if (!res.ok && res.status !== 412) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return { key: blob.key, sha256: blob.sha256, bytes: blob.bytes };
}

/**
 * Upload an immutable raw payload (such as `icons/<tag>.json`) with `If-None-Match: *`.
 * Treats `412` as idempotent success when the exact content-addressed key already exists.
 */
export async function putImmutableRaw(store: IStoreCapability, key: string, body: string | Uint8Array): Promise<void> {
  const res = await store.put(key, body, {
    contentType: JSON_CONTENT_TYPE,
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    ifNoneMatch: '*',
  });
  await res.arrayBuffer();
  if (!res.ok && res.status !== 412) throw new IdentityError('IDENTITY_UNAVAILABLE');
}

async function readRemoteManifest(store: IStoreCapability): Promise<{
  readonly exists: boolean;
  readonly etag: string | null;
  readonly manifest: ISiteManifest | null;
}> {
  const res = await store.get(MANIFEST_PATH);
  if (res.status === 404) {
    await res.body?.cancel();
    return { exists: false, etag: null, manifest: null };
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const etag = res.headers.get('etag');
  let parsed: ISiteManifest | null = null;
  try {
    parsed = parseSiteManifest(await res.json());
  } catch {
    parsed = null;
  }
  return { exists: true, etag, manifest: parsed };
}

/**
 * Monotonically sync SQLite's authoritative `ISiteManifest` to R2 `manifest.json` using conditional PUTs.
 * Never overwrites a newer revision already published to R2 by a concurrent writer.
 */
export async function syncSiteManifest(
  store: IStoreCapability,
  manifests: SqlContentManifest,
  projectId: string,
  targetRevision?: number,
): Promise<ISiteManifest> {
  let useCachedEtag = true;

  for (let attempt = 0; attempt < MANIFEST_SYNC_ATTEMPTS; attempt++) {
    const [head, manifest] = await Promise.all([
      manifests.readHead(projectId),
      manifests.buildManifest(projectId),
    ]);
    if (targetRevision !== undefined && manifest.revision < targetRevision) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }

    let exists: boolean;
    let etag: string | null;
    if (useCachedEtag && head?.manifestEtag) {
      exists = true;
      etag = head.manifestEtag;
    } else {
      const remote = await readRemoteManifest(store);
      if (remote.manifest && remote.manifest.revision >= manifest.revision) {
        await manifests.markManifestSynced(projectId, remote.manifest.revision, remote.etag);
        return remote.manifest;
      }
      exists = remote.exists;
      etag = remote.etag;
    }

    const meta: IPutMeta = exists
      ? (etag ? { contentType: JSON_CONTENT_TYPE, cacheControl: 'no-cache', ifMatch: etag } : { contentType: JSON_CONTENT_TYPE, cacheControl: 'no-cache' })
      : { contentType: JSON_CONTENT_TYPE, cacheControl: 'no-cache', ifNoneMatch: '*' };

    const putRes = await store.put(MANIFEST_PATH, JSON.stringify(manifest), meta);
    const putOk = putRes.ok;
    const putStatus = putRes.status;
    const nextEtag = putRes.headers.get('etag');
    await putRes.arrayBuffer();

    if (putOk) {
      await manifests.markManifestSynced(projectId, manifest.revision, nextEtag);
      return manifest;
    }
    if (putStatus === 412) {
      useCachedEtag = false;
      continue;
    }
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  // Final check: a concurrent writer may have already published a revision >= ours.
  const [manifest, remote] = await Promise.all([
    manifests.buildManifest(projectId),
    readRemoteManifest(store),
  ]);
  if (remote.manifest && remote.manifest.revision >= manifest.revision) {
    await manifests.markManifestSynced(projectId, remote.manifest.revision, remote.etag);
    return remote.manifest;
  }
  throw new IdentityError('IDENTITY_UNAVAILABLE');
}

export interface IRebuiltProjectSummary {
  readonly id: string;
  readonly subdomain: string;
  readonly pages: number;
  readonly prefabs: number;
  readonly drafts: number;
  readonly revision: number;
}

export interface IRebuildManifestsResult {
  readonly rebuilt: readonly IRebuiltProjectSummary[];
  readonly skipped: readonly string[];
}

async function readJsonFromStore(store: IStoreCapability, key: string): Promise<unknown> {
  const res = await store.get(key);
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Operator-only cutover helper: builds `project_content_*` rows, immutable `blobs/<sha256>.json`,
 * and `manifest.json` from existing legacy R2 objects for active projects lacking a manifest head.
 */
export async function rebuildProjectManifests(input: {
  readonly database: ISqlDatabase;
  readonly openStore: (project: IProjectRecord) => IStoreCapability | null;
  readonly projectId?: string;
}): Promise<IRebuildManifestsResult> {
  const query = input.projectId
    ? input.database.prepare('SELECT id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, disabled_distributions, ready FROM projects WHERE id = ? AND status = \'active\' AND ready = 1').bind(input.projectId)
    : input.database.prepare('SELECT id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, disabled_distributions, ready FROM projects WHERE status = \'active\' AND ready = 1 ORDER BY subdomain');
  const rows = await query.all<{
    id: string; subdomain: string; status: string; mode: string; storage_bucket: string | null;
    storage_prefix: string; created_at: string; public_origin: string | null; namespace: string;
    disabled_distributions: string; ready: number;
  }>();
  const manifests = new SqlContentManifest(input.database);
  const rebuilt: IRebuiltProjectSummary[] = [];
  const skipped: string[] = [];

  for (const row of rows.results) {
    if (await manifests.readHead(row.id)) {
      skipped.push(row.subdomain);
      continue;
    }
    const project: IProjectRecord = {
      id: row.id,
      subdomain: row.subdomain,
      status: 'active',
      mode: row.mode as IProjectRecord['mode'],
      storage: { bucket: row.storage_bucket, prefix: row.storage_prefix },
      createdAt: row.created_at,
      publicOrigin: row.public_origin,
      namespace: row.namespace,
      disabledDistributions: JSON.parse(row.disabled_distributions || '[]') as string[],
      ready: row.ready === 1,
    };
    const store = input.openStore(project);
    if (!store) {
      skipped.push(row.subdomain);
      continue;
    }

    const listed = await store.list('');
    const keys = listed.map((one) => one.key);
    const rawConfig = await readJsonFromStore(store, CONFIG_PATH);
    const configObj = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
      ? { ...(rawConfig as Record<string, unknown>), namespace: (rawConfig as Record<string, unknown>).namespace ?? project.namespace }
      : { namespace: project.namespace };
    const icon = siteIconPointerOf(await readJsonFromStore(store, ICON_PATH));
    const gone = keys
      .filter((k) => k.startsWith(GONE_PREFIX))
      .map((k) => parseGoneKey(k.slice(GONE_PREFIX.length)))
      .filter((p): p is string => p !== null);

    const scopesResult = await input.database.prepare('SELECT id FROM project_scopes WHERE project_id = ?').bind(project.id).all<{ id: string }>();
    const validScopes = new Set(scopesResult.results.map((s) => s.id));
    const fallbackScope = validScopes.has('common') ? 'common' : (scopesResult.results[0]?.id ?? 'common');

    const nowMs = Date.now();
    const generation = `1-${crypto.randomUUID()}`;
    const statements: ISqlStatement[] = [
      input.database.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, manifest_etag, updated_at_ms) '
        + 'VALUES (?, 1, ?, ?, ?, ?, 0, NULL, ?)',
      ).bind(project.id, generation, JSON.stringify(configObj), icon?.tag ?? null, icon?.type ?? null, nowMs),
    ];
    for (const pattern of new Set(gone)) {
      statements.push(input.database.prepare('INSERT OR IGNORE INTO project_content_gone (project_id, pattern) VALUES (?, ?)').bind(project.id, pattern));
    }

    const metaKeys = keys.filter((k) => parseContentPath(k)?.kind === 'meta');
    let pageCount = 0;
    let prefabCount = 0;
    let draftCount = 0;

    for (const metaKey of metaKeys) {
      const target = parseContentPath(metaKey);
      if (target?.kind !== 'meta') continue;
      const rawMeta = await readJsonFromStore(store, metaKey);
      if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) continue;
      const meta = rawMeta as {
        scopeId?: unknown; accessVersion?: unknown; live?: unknown; versions?: unknown;
        locked?: unknown; type?: unknown; endpoint?: unknown; names?: unknown;
      };
      const lookupKey = `${target.collection}/${target.name}`;
      const existing = await input.database.prepare(
        'SELECT resource_id, incarnation, scope_id, access_version FROM resource_ownership WHERE project_id = ? AND kind = ? AND lookup_key = ? AND state = \'live\'',
      ).bind(project.id, target.collection, lookupKey).first<{ resource_id: string; incarnation: string; scope_id: string | null; access_version: number }>();

      const resourceId = existing?.resource_id ?? crypto.randomUUID();
      const incarnation = existing?.incarnation ?? crypto.randomUUID();
      const candidateScope = typeof meta.scopeId === 'string' && validScopes.has(meta.scopeId) ? meta.scopeId : fallbackScope;
      const scopeId = existing?.scope_id ?? candidateScope;
      const accessVersion = existing?.access_version ?? (typeof meta.accessVersion === 'number' && Number.isSafeInteger(meta.accessVersion) && meta.accessVersion >= 1 ? meta.accessVersion : 1);

      if (!existing) {
        statements.push(input.database.prepare(
          'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) VALUES (?, ?, ?, ?, ?, ?, ?, \'live\')',
        ).bind(project.id, resourceId, target.collection, lookupKey, incarnation, scopeId, accessVersion));
      }

      const versionsMap = meta.versions && typeof meta.versions === 'object' && !Array.isArray(meta.versions)
        ? meta.versions as Record<string, unknown>
        : {};
      const liveRev = typeof meta.live === 'number' && Number.isSafeInteger(meta.live) && meta.live >= 1 ? meta.live : null;
      let maxRev = liveRev ?? 0;

      const versionStatements: ISqlStatement[] = [];
      for (const [revStr, rawStatus] of Object.entries(versionsMap)) {
        const rev = Number(revStr);
        if (!Number.isSafeInteger(rev) || rev < 1) continue;
        const status = rawStatus === 'published' || rawStatus === 'archived' ? rawStatus : null;
        if (!status) continue;
        const doc = await readJsonFromStore(store, `${target.collection}/${target.name}/versions/${rev}.json`);
        if (!doc || typeof doc !== 'object') continue;
        const uploaded = await putImmutableBlob(store, doc);
        const pattern = target.collection === 'pages' && typeof (doc as { pattern?: unknown }).pattern === 'string'
          ? (doc as { pattern: string }).pattern
          : null;
        const rootsEntry = rootsEntryOf(target.collection, doc);
        if (rev > maxRev) maxRev = rev;
        versionStatements.push(input.database.prepare(
          'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(project.id, resourceId, rev, status, uploaded.key, uploaded.sha256, pattern, JSON.stringify(rootsEntry), nowMs));
      }

      const draftPrefix = `${target.collection}/${target.name}/drafts/`;
      const draftKeys = keys.filter((k) => k.startsWith(draftPrefix) && parseContentPath(k)?.kind === 'draft');
      const draftStatements: ISqlStatement[] = [];
      for (const draftKey of draftKeys) {
        const dt = parseContentPath(draftKey);
        if (dt?.kind !== 'draft') continue;
        const doc = await readJsonFromStore(store, draftKey);
        if (!doc || typeof doc !== 'object') continue;
        const uploaded = await putImmutableBlob(store, doc);
        const d = doc as { seq?: unknown; baseRev?: unknown; title?: unknown; pattern?: unknown; createdAt?: unknown };
        const seq = typeof d.seq === 'number' && Number.isSafeInteger(d.seq) && d.seq >= 1 ? d.seq : 1;
        const baseRev = typeof d.baseRev === 'number' && Number.isSafeInteger(d.baseRev) && d.baseRev >= 1 ? d.baseRev : null;
        draftStatements.push(input.database.prepare(
          'INSERT INTO project_content_drafts (project_id, resource_id, draft_id, seq, base_rev, blob_key, blob_sha256, created_at, title, pattern, updated_at_ms) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(
          project.id,
          resourceId,
          dt.draftId,
          seq,
          baseRev,
          uploaded.key,
          uploaded.sha256,
          typeof d.createdAt === 'string' ? d.createdAt : null,
          typeof d.title === 'string' ? d.title : null,
          typeof d.pattern === 'string' ? d.pattern : null,
          nowMs,
        ));
        draftCount++;
      }

      const namesJson = meta.names && typeof meta.names === 'object' && !Array.isArray(meta.names) ? JSON.stringify(meta.names) : null;
      const entityType = meta.type === 'page' || meta.type === 'unit' ? meta.type : null;
      const entityEndpoint = meta.endpoint === 'handler' || meta.endpoint === 'action' ? meta.endpoint : null;
      statements.push(input.database.prepare(
        'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
      ).bind(
        project.id,
        resourceId,
        target.collection,
        target.name,
        liveRev,
        maxRev + 1,
        meta.locked === true ? 1 : 0,
        entityType,
        entityEndpoint,
        namesJson,
      ));
      statements.push(...versionStatements, ...draftStatements);
      if (target.collection === 'pages') pageCount++;
      else prefabCount++;
    }

    await input.database.batch(statements);
    const synced = await syncSiteManifest(store, manifests, project.id, 1);
    rebuilt.push({ id: project.id, subdomain: project.subdomain, pages: pageCount, prefabs: prefabCount, drafts: draftCount, revision: synced.revision });
  }

  return { rebuilt, skipped };
}
