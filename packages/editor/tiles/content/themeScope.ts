// The THEMES AROUND a node, as the editor sees them — what the styler offers a block to name
// (`var(--theme-accent)`) and what the canvas's theme control switches. A theme is any node whose
// settings are theme settings (@mosetta/core theme.ts): a theme block on the node's path from the
// root, or one a prefab on that path wraps its outlet in (the site's theme prefab around the page).
import { cleanThemeSettings, themeVariable } from '@mosetta/core/internal';
import type { IStyleVariable } from '@mosetta/core';
import type { IThemeSettings, IThemeVariant } from '@mosetta/core/internal';
import { isOutletReference } from '@mosetta/content';
import type { IBlueprintNodeDoc } from '@mosetta/content';

/** the editor view a theme is previewed under: the canvas's pick, never the reader's */
export const themeViewName = (storageKey: string): string => `theme:${storageKey}`;

export interface IThemeView {
  readonly id: string;
}

type TTreeOf = (reference: string) => IBlueprintNodeDoc | null;

/** the nodes from the root down to the node's parent; empty when the node is not in the tree */
function pathTo(root: IBlueprintNodeDoc, id: string): IBlueprintNodeDoc[] {
  if (root.id === id) return [];
  for (const child of root.children ?? []) {
    const below = pathTo(child, id);
    if (below.length || child.id === id) return [root, ...below];
  }
  return [];
}

/** the themes a prefab wraps its outlet in, outermost first */
function themesAroundOutlet(root: IBlueprintNodeDoc): IThemeSettings[] {
  const walk = (node: IBlueprintNodeDoc, around: IThemeSettings[]): IThemeSettings[] | null => {
    if (isOutletReference(node.reference)) return around;
    const own = cleanThemeSettings(node.settings);
    const next = own ? [...around, own] : around;
    for (const child of node.children ?? []) {
      const found = walk(child, next);
      if (found) return found;
    }
    return null;
  };
  return walk(root, []) ?? [];
}

/** every theme around the node, outermost first */
export function themesAround(doc: IBlueprintNodeDoc, nodeId: string, treeOf: TTreeOf): IThemeSettings[] {
  return pathTo(doc, nodeId).flatMap((node) => {
    const own = cleanThemeSettings(node.settings);
    const tree = treeOf(node.reference);
    return [...(own ? [own] : []), ...(tree ? themesAroundOutlet(tree) : [])];
  });
}

/** the theme the author is looking at: the canvas's pick for it, else its default */
export function shownTheme(settings: IThemeSettings, views: Readonly<Record<string, unknown>>): IThemeVariant {
  const view = views[themeViewName(settings.storageKey)] as IThemeView | null | undefined;
  return settings.themes.find((t) => t.id === view?.id)
    ?? settings.themes.find((t) => t.id === settings.defaultTheme)
    ?? settings.themes[0];
}

/** the variables a style may name around the node — an inner theme overrides an outer one, key by key */
export function themeVariablesAround(themes: readonly IThemeSettings[], views: Readonly<Record<string, unknown>>): IStyleVariable[] {
  const byKey = new Map<string, IStyleVariable>();
  for (const settings of themes) {
    const shown = shownTheme(settings, views);
    for (const v of settings.variables) {
      const value = shown?.values[v.key];
      byKey.set(v.key, { name: themeVariable(v.key), label: v.label, kind: v.kind, ...(value ? { value } : {}) });
    }
  }
  return [...byKey.values()];
}
