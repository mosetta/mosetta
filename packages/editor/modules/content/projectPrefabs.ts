// The project's OWN prefabs as the editor offers and shows them: the project's namespace (a prefab
// of the project is referenced under it), the published prefabs and their live trees. One set of
// shared, cached queries — the palette offers them, the tree shows their blocks read-only, an
// instance's form reads their open fields. A library's prefab (the workbench) is not the project's:
// nothing here knows its tree, and it is shown by its name only.
import { useEffect, useMemo, useRef } from 'react';
import type { DiContainer } from '@mosetta/di';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/client';
import { projectNamespaceOf, unitOf } from '@mosetta/content';
import { IPrefabTree, listPagesToken, prefabTreesToken, projectConfigToken } from './contentCommon';
import { ensurePrefabTrees } from './prefabParts';

export interface IProjectPrefabs {
  /** the project's namespace — null until the config is in, or when it names none */
  readonly namespace: string | null;
  /** the published prefabs with their live trees, by name */
  readonly prefabs: readonly IPrefabTree[];
  /** the tree a prefab node embeds, when the prefab is the project's and published */
  treeOf(reference: string): IPrefabTree | null;
}

const MANUAL = { start: EServerActionStart.START_MANUAL } as const;

/**
 * `enabled` must not change over the hook's life: a query's start mode is fixed at its first
 * render (a specimen asks no server, the real workbench always does).
 */
export function useProjectPrefabs(enabled = true): IProjectPrefabs {
  const start = enabled ? {} : MANUAL;
  const config = useServerAction({ token: projectConfigToken, input: {}, ...start });
  const listing = useServerAction({ token: listPagesToken, input: { kind: 'prefabs' }, ...start });
  // the names hold while the listing is asked again (an edit invalidates it): the trees' query
  // keeps its key instead of flickering through an empty one
  const known = useRef<string[]>([]);
  if (listing.isSuccess() && listing.serverData.ok) {
    const names = listing.serverData.pages.filter((p) => p.meta.live != null).map((p) => p.name).sort();
    if (names.join('|') !== known.current.join('|')) known.current = names;
  }
  const names = known.current;
  const trees = useServerAction({ token: prefabTreesToken, input: { names }, ...start });
  const namespace = config.isSuccess() && config.serverData.ok ? projectNamespaceOf(config.serverData.config) : null;
  const prefabs = useMemo(() => (trees.isSuccess() && trees.serverData.ok ? trees.serverData.prefabs : []), [trees]);
  return useMemo(() => ({
    namespace,
    prefabs,
    treeOf(reference: string) {
      const unit = unitOf(reference);
      return unit && unit.namespace === namespace ? prefabs.find((p) => p.name === unit.name) ?? null : null;
    },
  }), [namespace, prefabs]);
}

/** the trees handed to the workbench's PrefabTrees — code without hooks reads a prefab's blocks there */
export function useFeedPrefabTrees(di: DiContainer, project: IProjectPrefabs): void {
  useEffect(() => ensurePrefabTrees(di).feed(project.treeOf), [di, project]);
}
