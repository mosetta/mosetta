import { DEPS_INDEX_KEY, parseDepsIndex } from '@mosetta/core/catalog';
import { isDepId } from '@mosetta/runtime/naming';
import type { ITileDescriptor } from '../scriptEntries';

/**
 * An independently released palette can reference an SDK version no current host
 * palette bundles. Resolve those exact public dependencies before sending the
 * page catalog to the browser. The index must never add a tile or change an owner.
 */
export async function completeSharedDescriptors(
  entities: readonly ITileDescriptor[],
  read: (key: string) => Promise<Response>,
): Promise<readonly ITileDescriptor[]> {
  const seen = new Set(entities.map(({ id }) => id));
  const pending = new Set<string>();
  const collect = (entry: ITileDescriptor): void => {
    for (const list of [entry.dependencies, entry.lazyDependencies]) {
      for (const id of list ?? []) {
        if (!seen.has(id) && isDepId(id)) pending.add(id);
      }
    }
  };
  for (const entry of entities) collect(entry);
  if (!pending.size) return entities;

  try {
    const response = await read(DEPS_INDEX_KEY);
    if (!response.ok) {
      await response.body?.cancel();
      return entities;
    }
    const index = parseDepsIndex<ITileDescriptor>(await response.json());
    if (!index) return entities;
    const added: ITileDescriptor[] = [];
    // Set iteration includes transitive dependencies added during the walk, once per id.
    for (const id of pending) {
      const entry = index.entries[id];
      if (!entry || entry.id !== id || entry.provider || !entry.integrity) continue;
      added.push(entry);
      collect(entry);
    }
    return added.length ? [...entities, ...added] : entities;
  } catch {
    // fallback: the dependency index is optional on older stores. Preserve normal browser discovery.
    return entities;
  }
}
