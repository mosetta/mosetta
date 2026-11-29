// Pure domain model and insertion logic for the BlockPicker.
import { EditingSession, prefabReference } from '@mosetta/content';
import type { ICatalogEntry, ILibraryPrefabEntry } from '@mosetta/content';
import type { ITilesHolder } from '@mosetta/runtime/client';
import type { IPrefabTree } from './contentCommon';

/** which branches the user folded away — an arrangement, like the dock's; never content */
export const COLLAPSED_KEY = 'mosetta-editor:palette-collapsed';
/** what was inserted last, newest first — a habit of this browser, never content */
export const RECENT_BLOCKS_KEY = 'mosetta-editor:recent-blocks';
export const PREFABS_BRANCH = 'prefabs of this site';
export const RECENT_BRANCH = 'recently used';

export interface IPickItem {
  readonly key: string;
  readonly kind: 'prefab' | 'component';
  readonly label: string;
  readonly text: string;
  readonly branch: string;
  readonly component?: ICatalogEntry;
  readonly prefab?: IPrefabTree;
  readonly library?: ILibraryPrefabEntry;
}

interface IComponentModuleShape {
  defaultSettings?: () => Record<string, unknown>;
}

/** Pure helpers for assembling, tagging, grouping, and inserting block picker entries. */
export class BlockPickerModel {
  static tagOf(item: { readonly branch: string; readonly component?: ICatalogEntry }): string {
    return item.component ? `${item.component.reference.namespace}@${item.component.reference.version}` : item.branch;
  }

  static buildItems(options: {
    readonly components: readonly ICatalogEntry[];
    readonly libraryPrefabs: readonly ILibraryPrefabEntry[];
    readonly projectPrefabs: readonly IPrefabTree[];
    readonly projectNamespace: string | null;
    readonly specimen: boolean;
    readonly editingPrefab: boolean;
  }): IPickItem[] {
    const { components, libraryPrefabs, projectPrefabs, projectNamespace, specimen, editingPrefab } = options;
    return [
      ...(specimen || editingPrefab || !projectNamespace ? [] : projectPrefabs.map((prefab): IPickItem => ({
        key: prefabReference(projectNamespace, prefab.name),
        kind: 'prefab',
        label: prefab.name,
        text: prefab.name,
        branch: PREFABS_BRANCH,
        prefab,
      }))),
      ...components.filter((c) => !c.isRoot && !c.internal).map((c): IPickItem => ({
        key: c.id,
        kind: 'component',
        label: c.reference.name,
        text: c.reference.name,
        branch: c.reference.namespace,
        component: c,
      })),
      ...(editingPrefab ? [] : libraryPrefabs.map((p): IPickItem => ({
        key: p.reference,
        kind: 'prefab',
        label: p.name,
        text: p.name,
        branch: p.namespace,
        library: p,
      }))),
    ];
  }

  static buildGroups(items: readonly IPickItem[], shown: readonly IPickItem[], recentKeys: readonly string[]): Map<string, IPickItem[]> {
    const groups = new Map<string, IPickItem[]>();
    const recentItems = recentKeys
      .map((key) => items.find((item) => item.key === key))
      .filter((item): item is IPickItem => item !== undefined)
      .map((item): IPickItem => ({ ...item, branch: RECENT_BRANCH }));
    if (recentItems.length) groups.set(RECENT_BRANCH, recentItems);
    for (const item of shown) groups.set(item.branch, [...(groups.get(item.branch) ?? []), item]);
    return groups;
  }

  static async insertItem(holder: ITilesHolder, session: EditingSession, item: IPickItem): Promise<void> {
    if (item.kind === 'prefab') {
      session.insertNode(item.key, {});
      return;
    }
    const loaded: { module?: unknown } | undefined = holder.loadModule
      ? await holder.loadModule(item.key, item.component?.base)
      : holder.getModule(item.key);
    const mod = loaded?.module as IComponentModuleShape | undefined;
    session.insertNode(item.key, mod?.defaultSettings ? mod.defaultSettings() : {});
  }
}
