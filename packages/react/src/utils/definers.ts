/**
 * @doc Defining a tile's sides
 *
 * A tile's sides are plain objects given to a definer, one per side: `defineComponentSide` (what
 * the visitor sees, with its `defaultSettings()`), `defineEditorSide` (from `@mosetta/react/editor`:
 * its form, preview and variants in the editor), `defineFallbackSide` (what renders when a block
 * fails), `defineRootComponentSide` (a page root: the chrome around a page's tree and the way to
 * mount it). A definer only types the object; the build reads which definer a side imported to
 * know what the side is. The hooks a side reads with are in
 * {@link @mosetta/react/hooks/NodeContext|settings and children}.
 */

/**
 * @topic The component side
 *
 * `Component` renders the block; `defaultSettings()` is copied into a node when the block is
 * placed. `bindable` names the settings that may hold a reference instead of a value, each with
 * the type it holds (`{ text: 'text', href: 'url' }`): the editor offers a provider of that type —
 * translations for texts — and `useSettings` resolves the reference before the block sees it.
 * `provides` makes the block such a provider: a name and a pure adapter over its own settings that
 * other blocks' settings may reference as `{ "$ref": "<name>/<key>" }`. `editorChrome` says the
 * editor side has a part for the page's toolbar. `private` marks a tile whose SSR render requires
 * per-visitor request headers (cookies, Authorization, or custom headers); pages containing a
 * private tile bypass shared HTML caching and are served with `Cache-Control: private, no-store`.
 */

/**
 * @topic The editor side
 *
 * Optional: without one the block's settings are edited by their schema. `Component` is the form
 * (it reads and writes through `useSettingsDraft`); `Endpoint` is the form of an address of the
 * site pointed at one of the tile's handlers. `preview` says how the block is shown before it is
 * placed — `'self'` (itself with default settings) or a small tree; without one the picker shows
 * no preview. `previewServices` arrange the specimen's environment (a seeded session, canned
 * data) so the real component renders. `previewSize` hints the optimal preview stage width in
 * the palette wall (`'compact'` ≈ 320px, `'card'` ≈ 520px default, `'wide'` ≈ 1024px, or explicit
 * `{ width, height? }`) and is emitted into the release manifest before tile JS loads. `variants`
 * are its states worth seeing side by side, by name, as settings over `defaultSettings()` and
 * children. `upgrade(settings, from)` moves settings written for an earlier version when an author
 * updates the block on a page; without it the settings move as they are and what the new version
 * added comes from `defaultSettings()`.
 */

/**
 * @topic The page root
 *
 * A page's root is a component side whose `Component` takes the page's tree (`moduleTreeNode`)
 * and renders the chrome around it; the application's container is born inside it, so the same
 * code serves the browser and the server. `mount(element, { tree })` puts a tree into an element
 * for a host that is not the page — the editor previewing a block, a panel showing a form — and
 * answers a handle that renders another tree or unmounts. A root is never offered as a block.
 */

/**
 * @pitfall Rendering on the server
 *
 * Pages are rendered on the server first. Do not touch `window`, `document` or `localStorage`
 * while rendering or at the top of a module — only in effects and event handlers. What must reach
 * the page's head goes through `useAddToHead` during render, not through an effect.
 */

import type { IBlueprintNode, IExtensionSlotTarget, IVariantSlotSwitch } from '@mosetta/core';
import type { IMountPreview, IRefProviderDeclaration, ISsrRenderChannel, TBindableType } from '@mosetta/runtime/client';
import type { DiContainer, TConstructable } from '@mosetta/di';
import type { FC } from 'react';

export interface IWithComponent<T = {}> {
  readonly Component: FC<T>;
}

export interface IComponentSide<TSettings> {
  readonly Component: FC;
  readonly defaultSettings: () => TSettings;
  /**
   * This block HANDS OUT values other blocks' settings may reference (`{ "$ref": "<name>/<key>" }`):
   * a name and a pure adapter over this block's own settings. The page resolves references with
   * it while rendering, the editor reads and writes through it.
   */
  readonly provides?: IRefProviderDeclaration<TSettings>;
  /**
   * The settings of this block that MAY hold a reference instead of a literal — the visible
   * contract a provider's editor relies on when it binds a page's fields — each with the TYPE of
   * what it holds: `{ text: 'text', href: 'url' }`. A provider of that type is offered for the
   * field and takes it under its wing in bulk or automatically (i18n links the texts, never an
   * address). The list form (`['text']`) still works: settings of no declared type, bindable by
   * hand only.
   */
  readonly bindable?: readonly (keyof TSettings & string)[] | Readonly<Partial<Record<keyof TSettings & string, TBindableType>>>;
  /**
   * This block's editor facet has a part for the PAGE (`<PageInspector>` — i18n's language, a
   * theme's pick for the canvas): the editor mounts it among the canvas tools, with the node's
   * settings as `subject`. A block that `provides` references has one implied.
   */
  readonly editorChrome?: boolean;
  /** Named UI extension slots this tile opens via `<ExtensionSlot>`. */
  readonly definesSlots?: readonly string[];
  /** Target UI extension slot this guest tile attaches to. */
  readonly extendsSlot?: IExtensionSlotTarget;
  /** Render only the selected child slot. The setting names a variant as `<palette>:<key>`. */
  readonly variantSlotSwitch?: IVariantSlotSwitch;
  /**
   * Marks this tile as requiring per-visitor request headers (cookies, Authorization, or custom
   * headers) during SSR. Pages containing a private tile bypass shared HTML caching and are served
   * with `Cache-Control: private, no-store`.
   */
  readonly private?: boolean;
}

/**
 * How a block asks to be SHOWN before it is placed (the palette's hover preview) — as DATA, so
 * that showing it never requires being written in the host's framework.
 *
 * - `'self'` — "me, with my own default settings"; the common answer, and one word long.
 * - a tree — anything richer: the block with children, inside a wrapper, or under a root module
 *   of its own (`reference`) which is free to register whatever services the specimen needs.
 *
 * No declaration, no preview: a block rendered alone out of any composition is a guess, and a
 * guess shown as "this is what you are about to place" is worse than no answer.
 */
export type TPreviewSpec = 'self' | IPreviewTree;

export interface IPreviewTree {
  /** root module to mount the specimen with; omitted → the host's own */
  readonly reference?: string;
  readonly children: readonly IBlueprintNode[];
}

export type TPreviewSizePreset = 'compact' | 'card' | 'wide';

export interface IPreviewSizeDimensions {
  readonly width: number;
  readonly height?: number;
}

/**
 * Optimal stage width hint for rendering a tile in the palette preview wall before its JS loads:
 * `'compact'` (~320px), `'card'` (~520px default), `'wide'` (~1024px), or explicit `{ width, height? }`.
 */
export type TPreviewSize = TPreviewSizePreset | IPreviewSizeDimensions;

/**
 * One named state of a block worth seeing — "Primary", "Without a description", "Three columns".
 * The workbench shows every variant of a block side by side, live, on the block's own page, and
 * opens any of them in its playground (the block's real settings form, nothing saved).
 */
export interface IBlockVariant<TSettings = Record<string, unknown>> {
  /** what the variant is called, short */
  readonly name: string;
  /** a sentence on what it is for */
  readonly description?: string;
  /** settings over the block's `defaultSettings()` */
  readonly settings?: Partial<TSettings>;
  /**
   * What the block holds — a container's blocks, each in its slot. Left out: what the Default
   * variant holds (the block as `preview` declares it, or nothing).
   */
  readonly children?: readonly IBlueprintNode[];
}

/**
 * A tile's EDITOR side — the form of its placements. `Component`: the settings of the tile's block
 * placed on a page; `Endpoint`: the settings of an ADDRESS of the site pointed at one of the tile's
 * handlers (its server side) — the address's placement of the handler, as a node is the block's.
 * Both read and write through `useSettingsDraft`; `useEditorEndpoint` says which handler an address
 * form is about. A side has the forms its tile needs: a server-only tile, `Endpoint` alone.
 */
export interface IEditorSide<TSettings = Record<string, unknown>> {
  readonly Component?: FC;
  /** the form of an address's settings — the handler's placement on the site */
  readonly Endpoint?: FC;
  readonly preview?: TPreviewSpec;
  /**
   * Optional stage width hint for the palette preview wall (`'compact'`, `'card'`, `'wide'`, or
   * `{ width, height? }`). Emitted into the release manifest so the wall reserves the right stage
   * width before loading tile JS.
   */
  readonly previewSize?: TPreviewSize;
  /**
   * DI services that arrange the SPECIMEN's environment so the LIVE component can render — a
   * seeded editing session, a canned data source. Registered into the preview application's
   * container before anything renders. A preview is the real component in an arranged world:
   * these mock its surroundings, never its markup.
   */
  readonly previewServices?: readonly TConstructable[];
  /**
   * The block's VARIANTS — its states worth seeing side by side, as data. "Default" (the block as
   * it is placed) needs no entry: it always comes first.
   */
  readonly variants?: readonly IBlockVariant<TSettings>[];
  /**
   * Settings written for an EARLIER version of the block (`from`, `1.2.0`), as this version reads
   * them — called when an author updates a block on a page. Without it, the settings move as they
   * are, and what this version added comes from its `defaultSettings()`.
   */
  readonly upgrade?: (settings: Record<string, unknown>, from: string) => Partial<TSettings>;
}

export interface IFallbackSide<TSettings> extends IComponentSide<TSettings> {
}

// NO di prop (SSR epic): the container is born INSIDE the Component —
// `useState(() => createAppContainer(...))` — so the same code path serves browser and server,
// and a cached server isolate gets a fresh container per request for free.
export interface IRootComponentProps {
  moduleTreeNode: IBlueprintNode;
  /** the mounting application's container (see IMountOptions.parentDi); absent for a page's own boot */
  readonly parentDi?: DiContainer;
  /** the host's word that this application is a specimen (see IMountOptions.preview) */
  readonly preview?: IMountPreview;
  // stamped by the ssr module during a server render, absent in the browser;
  // the root passes the WHOLE props object into createAppContainer so the channel rides along
  readonly ssrChannel?: ISsrRenderChannel;
}

/** what a host hands over when it asks for a tree to be put somewhere */
export interface IMountOptions {
  /** an ordinary page document: the root's chrome plus its children */
  readonly tree: IBlueprintNode;
  /**
   * The mounting application's own container — the Unity-editor door (PARENT_DI_TOKEN in the
   * mounted app). A mount is same-realm by construction (it takes a live element) and tokens
   * are string-keyed, so the door survives foreign package copies and foreign bindings; what a
   * host means to EXPOSE it registers under a named token in this container (the settings
   * draft), and everything else is the parent environment, deliberately open at editor time.
   */
  readonly parentDi?: DiContainer;
  /**
   * The host's word that this application is a SPECIMEN — addressed to the mounted CONTAINER
   * (the type feeds PREVIEW_TYPE_TOKEN; the services are DI classes arranging the specimen's
   * environment).
   */
  readonly preview?: IMountPreview;
}

export interface IMountHandle {
  /** put a different tree in the same application, without building it again */
  render(tree: IBlueprintNode): void;
  unmount(): void;
}

// The ROOT component module: an ordinary component facet whose Component is the page
// tree's root (chrome around the tree; DI is born inside it) — and, optionally, the way to PUT
// that tree somewhere.
//
// `mount` exists because rendering a distribution must not require being the page: a host (the
// editor previewing a block, a panel showing a settings form) has an element and a tree, and asks
// the root — the only thing that knows how to render its own tree — to do it. The page's own boot
// goes through the very same call, from the script facet.
//
// It is NOT filled in by the definer: this file is imported by every component facet, and a react
// implementation would drag react-dom into the closure of every block. The react binding hands out
// a ready pair instead — `defineRootComponentSide(defaultReactRoot)`, or `reactRoot(MyChrome)`
// for a root with its own chrome.
//
// Required, not optional: a half-contract ("some roots can be hosted") would leave every host
// guessing. The server render pays nothing for it — the isolate substitutes the react family at
// link time and no longer composes its artifacts at all (server closure.ts).
export interface IRootComponentSide {
  Component: FC<IRootComponentProps>;
  mount: (element: HTMLElement, options: IMountOptions) => IMountHandle;
  /** Named UI extension slots this root chrome opens via `<ExtensionSlot>`. */
  readonly definesSlots?: readonly string[];
  /** Render only the selected child slot of this page root. */
  readonly variantSlotSwitch?: IVariantSlotSwitch;
  /** A private root receives visitor headers during SSR and bypasses shared caching (`private, no-store`). */
  readonly private?: boolean;
}

export function defineRootComponentSide(module: IRootComponentSide): IRootComponentSide {
  return module;
}

export function defineComponentSide<TSettings>(module: IComponentSide<TSettings>): IComponentSide<TSettings> {
  return module;
}

export function defineEditorSide<TSettings = Record<string, unknown>>(module: IEditorSide<TSettings>): IEditorSide<TSettings> {
  return module;
}

export function defineFallbackSide<TSettings>(module: IFallbackSide<TSettings>): IFallbackSide<TSettings> {
  return module;
}

/**
 * Marks a module INTERNAL: a block of the tooling (an editor panel, the workbench shell, a preview
 * agent, the editor's own fallback) that the platform's pages place but no author should be
 * offered — the block picker leaves it out. Wraps any definer's result, so a component and a
 * fallback are marked the same way:
 *
 *   export default markInternalTile(defineComponentSide({ ... }));
 *
 * Merely importing the marker is the declaration: the build stamps the module `internal` by the
 * import the facet made, the way it stamps a page root. The module itself is untouched.
 */
export function markInternalTile<TModule>(module: TModule): TModule {
  return module;
}

