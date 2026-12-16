import { putAll } from '@mosetta/build/release-artifacts';
import { DEPS_INDEX_KEY, parseDepsIndex, parseReleaseManifestKey, parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';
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
    if (loaded) manifests.set(relKey, loaded.value);
  }, 2);
  return manifests;
}

function mergeManifests(releaseManifests: Map<string, IGcReleaseManifestLike>, privateManifests: Map<string, IGcReleaseManifestLike>): void {
  for (const [release, manifest] of privateManifests) {
    const shared = releaseManifests.get(release);
    releaseManifests.set(release, { entities: [...(shared?.entities ?? []), ...(manifest.entities ?? [])] });
  }
}

type TCatalog = Pick<IGcProjectSnapshot, 'publicIndexPalettes' | 'privateIndexPalettes' | 'indexedDependencies' | 'canSweepBindings' | 'releaseManifests'>;

export async function readGcCatalog(
  stores: { publicCode: GcStoreClient | null; privateCode: GcStoreClient | null },
  publicCodeObjects: readonly IGcObjectInfo[],
  privateCodeObjects: readonly IGcObjectInfo[],
): Promise<TCatalog> {
  const [pub, priv, deps, releaseManifests, privateManifests] = await Promise.all([
    stores.publicCode?.readIndex(STORE_INDEX_KEY, parseStoreIndex),
    stores.privateCode?.readIndex(STORE_INDEX_KEY, parseStoreIndex),
    stores.publicCode?.readIndex(DEPS_INDEX_KEY, parseDepsIndex),
    readReleaseManifests(stores.publicCode, publicCodeObjects),
    readReleaseManifests(stores.privateCode, privateCodeObjects),
  ]);
  mergeManifests(releaseManifests, privateManifests);
  return {
    publicIndexPalettes: pub?.palettes ?? {},
    privateIndexPalettes: priv?.palettes ?? {},
    indexedDependencies: Object.keys(deps?.entries ?? {}),
    canSweepBindings: stores.publicCode?.connector.intent === 'read-write' && stores.privateCode?.connector.intent === 'read-write',
    releaseManifests,
  };
}
