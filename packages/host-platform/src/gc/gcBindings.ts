import {
  isReleaseArtifactBindingKey,
  releaseArtifactBindingKey,
  releaseManifestOfBinding,
  RELEASE_BINDINGS_PREFIX,
} from '@mosetta/build/release-artifacts';
import type { GcStoreClient } from './gcStoreClient';
import { DEFAULT_GC_GRACE_WINDOW_MS } from './gcTypes';
import type { IGcObjectInfo, IGcPlannedObjectDelete, IGcProjectSnapshot } from './gcTypes';

interface IBindingGroup {
  readonly markers: IGcPlannedObjectDelete[];
  readonly files: IGcPlannedObjectDelete[];
  protected: boolean;
}

function indexedReleases(snapshot: IGcProjectSnapshot): Set<string> {
  const releases = new Set<string>();
  for (const index of [snapshot.publicIndexPalettes, snapshot.privateIndexPalettes ?? {}]) {
    for (const [pkg, entry] of Object.entries(index)) {
      for (const version of entry.versions ?? []) releases.add(`${pkg}@${version}`);
      if (entry.latest) releases.add(`${pkg}@${entry.latest}`);
    }
  }
  // Once retention prunes an old published version, its immutable claim is still final.
  for (const obj of snapshot.privateCodeObjects) {
    if (obj.key.startsWith('releases/retired/') && obj.key.endsWith('/manifest.json')) {
      releases.add(obj.key.slice('releases/retired/'.length, -'/manifest.json'.length));
    }
  }
  return releases;
}

interface IBindingPlan {
  readonly reserved: ReadonlySet<string>;
  readonly files: IGcPlannedObjectDelete[];
  readonly markers: IGcPlannedObjectDelete[];
  readonly incompleteBindings: number;
  readonly protectedByGraceWindow: number;
}

/** Group by canonical reservation, not by arbitrary paths from the marker body. */
export function planIncompleteBindings(snapshot: IGcProjectSnapshot, reachableDeps: ReadonlySet<string>): IBindingPlan {
  const indexed = indexedReleases(snapshot);
  const groups = new Map<string, IBindingGroup>();
  const cutoff = snapshot.nowMs - Math.max(DEFAULT_GC_GRACE_WINDOW_MS, snapshot.graceWindowMs);
  const collect = (side: 'public' | 'private', obj: IGcObjectInfo): void => {
    const marker = isReleaseArtifactBindingKey(obj.key);
    const key = marker ? obj.key : releaseArtifactBindingKey(side, obj.key);
    if (!key) return;
    const group: IBindingGroup = groups.get(key) ?? { markers: [], files: [], protected: false };
    groups.set(key, group);
    if (!Number.isFinite(obj.lastModifiedMs) || obj.lastModifiedMs! >= cutoff) group.protected = true;
    const item = { key: obj.key, size: obj.size, store: side === 'public' ? 'public-code' : 'private-code' } as const;
    if (marker) group.markers.push({ ...item, category: 'incompleteBinding' });
    else group.files.push({ ...item, category: obj.key.startsWith('deps/') ? 'orphanDep' : 'paletteRelease' });
  };
  for (const obj of snapshot.publicCodeObjects) collect('public', obj);
  for (const obj of snapshot.privateCodeObjects) collect('private', obj);
  const reserved = new Set<string>();
  const files: IGcPlannedObjectDelete[] = [];
  const markers: IGcPlannedObjectDelete[] = [];
  let protectedByGraceWindow = 0;
  let incompleteBindings = 0;
  for (const [key, group] of groups) {
    if (!group.markers.length) continue;
    const manifest = releaseManifestOfBinding(key);
    if (manifest) {
      const release = manifest.slice(0, -'/manifest.json'.length);
      // A publication can stop between the two root writes. Either root is evidence of publication.
      if (indexed.has(release)) continue;
      if (snapshot.referencedPaletteVersions.has(release)) continue;
    } else {
      const dep = key.slice(RELEASE_BINDINGS_PREFIX.length).match(/^deps\/(?:private|public)\/((?:@[^/]+\/)?[^/]+@[^/]+)\//);
      if (!dep || reachableDeps.has(dep[1])) continue;
    }
    reserved.add(key);
    if (snapshot.canSweepBindings === false) continue;
    if (group.protected) {
      protectedByGraceWindow += group.markers.length + group.files.length;
      continue;
    }
    incompleteBindings++;
    files.push(...group.files);
    markers.push(...group.markers);
  }
  return { reserved, files, markers, incompleteBindings, protectedByGraceWindow };
}

/** Preserve proof of publication before pruning the last root reference. */
export async function rememberPrunedBindings(snapshot: IGcProjectSnapshot, releases: readonly string[], store: GcStoreClient | null): Promise<void> {
  if (!store || !releases.length) return;
  const pruned = new Set(releases);
  for (const obj of snapshot.privateCodeObjects) {
    const release = releaseManifestOfBinding(obj.key)?.slice(0, -'/manifest.json'.length);
    if (release && pruned.has(release)) await store.rememberPublication(release);
  }
}
