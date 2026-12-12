// Layer 2 core model invariants:
// - Tile identity is fully qualified (`namespace`, `type`, `name`, `version`) and serialized as
//   `<pkg>@<ver>/<tile>` (or `<pkg>@<ver>/<tile>/<facet>`) on `IBlueprintNode.reference`.
// - Node `settings` are seeded from defaults at edit time and validated before publish; the runtime
//   never merges defaults or re-validates settings on the hot render path.
/**
 * @doc Tile references and nodes
 *
 * The two shapes everything else is built of: how a tile is named, and how a page's tree is made
 * of nodes. A TILE is a unit of code a site is built from — a block, most of all; its
 * `ITileReference` names it fully: `namespace` (the palette package it comes from,
 * `@mosetta/ui-kit-react`), `type` (`component` for a block), `name` (`heading`) and `version`
 * (`0.0.27`). Written as one string, the canonical tile id is
 * `@mosetta/ui-kit-react@0.0.27/heading/component` (and in a blueprint node reference, the
 * default `component` facet may be omitted as `@mosetta/ui-kit-react@0.0.27/heading`). That
 * string identifies the tile wherever one is asked for: in a node, in a catalog entry.
 *
 * A NODE (`IBlueprintNode`) is one placed tile in a page's tree: its `id`, unique on the page; its
 * `reference`, that string; its `settings`, what the tile's
 * {@link @mosetta/settings/settings|settings schema} describes; its `children`, nodes in turn; and
 * `slot`, the place in its parent it fills when the parent offers more than the default one —
 * {@link @mosetta/react/hooks/NodeContext#children-and-slots|children and slots} says how a block
 * offers them. Settings are complete and valid by the time a page is published — seeded from the
 * tile's defaults when the node is inserted — so the runtime never merges or validates them:
 * {@link @mosetta/react/hooks/NodeContext#defaults-are-not-merged|defaults are not merged}. On
 * a page's root the `versions` key of `settings` is reserved. The root of a page is a node with a
 * route pattern on it ({@link models/pageModels|pages and routes}). The `IWith…` interfaces are
 * the one-field pieces these are assembled from, for anything that carries an id, a version or a
 * reference.
 */

export interface IWithVersion {
  readonly version: string;
}

export interface IWithId {
  readonly id: string;
}

export interface IWithTileName {
  readonly name: string;
}

export interface IWithNamespace {
  readonly namespace: string;
}
export interface IWithType {
  readonly type: string;
}

export interface ITileReference {
  readonly name: string;
  readonly version: string;
  readonly namespace: string;
  readonly type: string;
}

export interface IWithTileReference {
  readonly reference: ITileReference;
}

export interface IBlueprintNode {
  readonly id: string;
  readonly reference: string;
  readonly children: IBlueprintNode[];
  readonly slot?: string;
  /**
   * Node settings: seeded from defaultSettings() at
   * insertion in the editor, complete-and-valid by the time they reach prod — the runtime never
   * merges or validates. On a PAGE root the `versions` key is reserved for version resolution config.
   */
  readonly settings?: Record<string, unknown>;
}

export interface IWithBlueprintNode {
  readonly moduleTreeNode: IBlueprintNode;
}

