import { putAll, RELEASE_BINDINGS_PREFIX } from '@mosetta/build/release-artifacts';
import { DEPS_INDEX_KEY, parseDepsIndex, parseReleaseManifestKey, parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { HostPlatformUnavailableError } from '../errors';
import type { GcStoreClient } from './gcStoreClient';
import type { IGcObjectInfo, IGcProjectSnapshot, IGcReleaseManifestLike } from './gcTypes';

async function readReleaseManifests(
  publicCode: GcStoreClient | null,
  publicCodeObjects: readonly IGcObjectInfo[],
): Promise<Map<string, IGcReleaseManifestLike>> {
  const manifests = new Map<string, IGcReleaseManifestLike>();
  if (!publicCode) return manifests;
  const keys = publicCodeObjects.filter((obj) => parseReleaseManifestKey(obj.key));
  await putAll(keys, async (obj) => {
    const relKey = obj.key.slice(0, -'/manifest.json'.length);
    const loaded = await publicCode.readJson<IGcReleaseManifestLike>(obj.key);
    if (!Array.isArray(loaded?.value?.entities)) throw new HostPlatformUnavailableError(`GC refused an unreadable manifest for ${relKey}`);
    manifests.set(relKey, loaded.value);
  }, 2);
  return manifests;
}

function mergeManifests(releaseManifests: Map<string, IGcReleaseManifestLike>, privateManifests: Map<string, IGcReleaseManifestLike>): void {
  for (const [release, manifest] of privateManifests) {
    const shared = releaseManifests.get(release);
    releaseManifests.set(release, { entities: [...(shared?.entities ?? []), ...(manifest.entities ?? [])] });
  }
}

// Only unregistered dependency groups can require an additional walk of the manifests.
function hasUnindexedDeps(objects: readonly IGcObjectInfo[], ids: readonly string[]): boolean {
  const pattern = /^deps\/((?:@[^/]+\/)?[^/]+@[^/]+)(?:\/|$)/;
  const indexed = new Set(ids.map((id) => pattern.exec(id)?.[1]));
  return objects.some(({ key }) => {
    const path = key.startsWith(RELEASE_BINDINGS_PREFIX) ? key.slice(RELEASE_BINDINGS_PREFIX.length).replace(/^deps\/(public|private)\//, 'deps/') : key;
    const dep = pattern.exec(path);
    return !!dep && !indexed.has(dep[1]);
  });
}

type TCatalog = Pick<IGcProjectSnapshot, 'publicIndexPalettes' | 'privateIndexPalettes' | 'indexedDependencies' | 'canSweepBindings' | 'releaseManifests'>;

function writablePair(stores: { publicCode: GcStoreClient | null; privateCode: GcStoreClient | null }): boolean {
  return stores.publicCode?.connector.intent === 'read-write' && stores.privateCode?.connector.intent === 'read-write';
}

export async function readGcCatalog(
  stores: { publicCode: GcStoreClient | null; privateCode: GcStoreClient | null },
  publicCodeObjects: readonly IGcObjectInfo[],
  privateCodeObjects: readonly IGcObjectInfo[],
): Promise<TCatalog> {
  if (!publicCodeObjects.length && !privateCodeObjects.length) return { publicIndexPalettes: {}, releaseManifests: new Map() };
  const [pub, priv, deps] = await Promise.all([
    stores.publicCode?.readIndex(STORE_INDEX_KEY, parseStoreIndex),
    stores.privateCode?.readIndex(STORE_INDEX_KEY, parseStoreIndex),
    stores.publicCode?.readIndex(DEPS_INDEX_KEY, parseDepsIndex),
  ]);
  const indexedDependencies = Object.keys(deps?.entries ?? {});
  const walk = hasUnindexedDeps([...publicCodeObjects, ...privateCodeObjects], indexedDependencies);
  const [releaseManifests, privateManifests] = await Promise.all([
    readReleaseManifests(stores.publicCode, walk ? publicCodeObjects : []),
    readReleaseManifests(stores.privateCode, walk ? privateCodeObjects : []),
  ]);
  mergeManifests(releaseManifests, privateManifests);
  return {
    publicIndexPalettes: pub?.palettes ?? {},
    privateIndexPalettes: priv?.palettes ?? {},
    indexedDependencies,
    canSweepBindings: writablePair(stores),
    releaseManifests,
  };
}
