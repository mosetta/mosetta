import { contentBlobOf, MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { IdentityError } from '@mosetta/identity';
import type { IPutMeta, IStoreCapability } from '@mosetta/stores';
import type { SqlContentManifest } from '@mosetta/tenancy';

export { rebuildProjectManifests } from './manifestRebuild';
export type { IRebuildManifestsResult, IRebuiltProjectSummary } from './manifestRebuild';
export { migrateOperatorContent, migrateOperatorGrants, migrateOperatorPalettes, migrateOperatorScopes } from './operatorMigration';
export type {
  IMigrateContentResult,
  IMigrateGrantsResult,
  IMigratePalettesResult,
  IMigrateScopesResult,
  IMigratedAttachmentRecord,
  IMigratedContentProject,
  IMigratedGrantRecord,
  IMigratedPaletteRecord,
  IMigratedScopeRecord,
} from './operatorMigration';

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const MANIFEST_SYNC_ATTEMPTS = 3;

type TManifestSyncSource = Pick<SqlContentManifest, 'readHead' | 'buildManifest' | 'markManifestSynced'>;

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
    // fallback: malformed remote manifest JSON is treated as unparsed and overwritten
    parsed = null;
  }
  return { exists: true, etag, manifest: parsed };
}

function conditionalManifestMeta(exists: boolean, etag: string | null): IPutMeta {
  if (exists && !etag) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return {
    contentType: JSON_CONTENT_TYPE,
    cacheControl: 'no-cache',
    ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }),
  };
}

/**
 * Monotonically sync SQLite's authoritative `ISiteManifest` to R2 `manifest.json` using conditional PUTs.
 * Never overwrites a newer revision already published to R2 by a concurrent writer.
 */
export async function syncSiteManifest(
  ...args: [store: IStoreCapability, manifests: TManifestSyncSource, projectId: string, targetRevision?: number]
): Promise<ISiteManifest> {
  const [store, manifests, projectId, targetRevision] = args;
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
    if (useCachedEtag && head?.manifestEtag && head.revision === manifest.revision && head.generation === manifest.generation) {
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

    const putRes = await store.put(MANIFEST_PATH, JSON.stringify(manifest), conditionalManifestMeta(exists, etag));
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
