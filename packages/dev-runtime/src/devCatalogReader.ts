// Reads a local three-tier catalog (`index.json` + `<pkg>@<ver>/manifest.json` + lazy `.component.json`) from FILES.
import { compareVersions } from '@mosetta/content';
import type { IModuleDescriptor } from '@mosetta/content';
import {
  extractPackageVersionsFromRefs,
  parseReleaseManifest,
  parseStoreIndex,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/core/catalog';
import type { IStoreIndex } from '@mosetta/core/catalog';
import { formatTileId, parseBlueprintRef, tileArtifactPath } from '@mosetta/core/naming';
import type { ILocalPalettePlatform } from '@mosetta/host-platform/dev-palettes';
import type { IFetcher } from './diskFetcher';

function collectManifestKeys(index: IStoreIndex, needed: Map<string, Set<string>> | null): string[] {
  const keys: string[] = [];
  for (const [pkg, entry] of Object.entries(index.palettes)) {
    const picked = needed
      ? [entry.latest, ...(needed.get(pkg) ?? [])].filter((v) => v && entry.versions.includes(v))
      : [entry.latest, ...entry.versions].filter(Boolean);
    for (const ver of new Set(picked)) keys.push(releaseManifestKeyOf(pkg, ver));
  }
  return keys;
}

function wantedCanonRefs(refs?: readonly string[]): Set<string> | null {
  if (!refs) return null;
  const wanted = new Set<string>();
  for (const ref of refs) {
    wanted.add(ref);
    const parsed = parseBlueprintRef(ref);
    if (parsed) wanted.add(`${parsed.pkg}@${parsed.version}/${parsed.tile}/${parsed.facet}`);
  }
  return wanted;
}

async function loadSettingsFor(
  files: IFetcher,
  desc: IModuleDescriptor,
  wanted: Set<string> | null,
): Promise<IModuleDescriptor> {
  if (desc.settings !== undefined || desc.hasSettings !== true) return desc;
  if (wanted && !wanted.has(desc.id)) return desc;
  const jsonKey = tileArtifactPath(desc.id, 'json');
  if (!jsonKey) return desc;
  const res = await files.fetch(`http://files/current/public/${jsonKey}`);
  if (!res.ok) {
    await res.body?.cancel();
    return desc;
  }
  const full = (await res.json()) as { settings?: Readonly<Record<string, unknown>> } | null;
  return full?.settings ? { ...desc, settings: full.settings } : desc;
}

function mergeDevEntities(lists: readonly (readonly IModuleDescriptor[])[], index: IStoreIndex): IModuleDescriptor[] {
  const byId = new Map<string, IModuleDescriptor>();
  for (const entity of lists.flat()) {
    if (entity?.id && !byId.has(entity.id)) byId.set(entity.id, entity);
  }
  for (const prefab of Object.values(index.prefabs ?? {})) {
    if (prefab?.id && !byId.has(prefab.id)) {
      byId.set(prefab.id, { id: prefab.id, reference: prefab.reference, assets: [], dependencies: [] });
    }
  }
  return [...byId.values()];
}

export async function readDevPublicCatalog(
  files: IFetcher | undefined,
  refs?: readonly string[],
): Promise<IModuleDescriptor[] | null> {
  if (!files) return null;
  const idxRes = await files.fetch(`http://files/current/public/${STORE_INDEX_KEY}`);
  if (!idxRes.ok) {
    await idxRes.body?.cancel();
    return null;
  }
  const index = parseStoreIndex(await idxRes.json());
  if (!index) return null;
  const keys = collectManifestKeys(index, refs?.length ? extractPackageVersionsFromRefs(refs) : null);
  const lists = await Promise.all(keys.map(async (key) => {
    const res = await files.fetch(`http://files/current/public/${key}`);
    if (!res.ok) {
      await res.body?.cancel();
      return [];
    }
    return parseReleaseManifest<IModuleDescriptor>(await res.json())?.entities ?? [];
  }));
  const wanted = wantedCanonRefs(refs);
  return Promise.all(mergeDevEntities(lists, index).map((desc) => loadSettingsFor(files, desc, wanted)));
}

function olderEditorRoots(local: readonly IModuleDescriptor[], refs: readonly string[], localIds: ReadonlySet<string>): IModuleDescriptor[] {
  const root = local.find(({ reference }) => reference?.namespace === '@mosetta/editor' && reference.name === 'page' && reference.type === 'component');
  if (!root) return [];
  return refs.flatMap((ref) => {
    const parsed = parseBlueprintRef(ref);
    if (parsed?.pkg !== '@mosetta/editor' || parsed.tile !== 'page' || parsed.facet !== 'component'
      || parsed.version === 'live' || compareVersions(parsed.version, root.reference.version) >= 0) return [];
    const id = formatTileId(parsed);
    return localIds.has(id) ? [] : [{ ...root, id, reference: { ...root.reference, version: parsed.version } }];
  });
}

function mergeSupplementalDescriptors(options: {
  readonly local: readonly IModuleDescriptor[];
  readonly twinDescriptors: readonly IModuleDescriptor[];
  readonly external: readonly IModuleDescriptor[] | undefined;
  readonly refs: readonly string[];
}): IModuleDescriptor[] {
  const { local, twinDescriptors, external, refs } = options;
  const merged = new Map<string, IModuleDescriptor>();
  for (const desc of local) merged.set(desc.id, desc);
  for (const desc of olderEditorRoots(local, refs, new Set(merged.keys()))) merged.set(desc.id, desc);
  for (const desc of [...twinDescriptors, ...(external ?? [])]) {
    if (!merged.has(desc.id)) merged.set(desc.id, desc);
  }
  const hasLocalEditor = local.some((d) => d.reference?.namespace === '@mosetta/editor');
  if (twinDescriptors.length && !hasLocalEditor) {
    for (const desc of olderEditorRoots(twinDescriptors, refs, new Set(merged.keys()))) merged.set(desc.id, desc);
  }
  return [...merged.values()];
}

export async function readDevPublicationCatalog(
  ...[files, palettes, refs, twin]: [
    files: IFetcher | undefined,
    palettes: Pick<ILocalPalettePlatform, 'descriptors'> | undefined,
    refs?: readonly string[],
    twin?: { descriptors(): IModuleDescriptor[] } | undefined,
  ]
): Promise<IModuleDescriptor[] | null> {
  const [local, external] = await Promise.all([readDevPublicCatalog(files, refs), palettes?.descriptors(refs)]);
  if (!local) return null;
  return mergeSupplementalDescriptors({ local, twinDescriptors: twin?.descriptors() ?? [], external, refs: refs ?? [] });
}
