import type { IBlueprintNode } from '@mosetta/core';
import type { IMountPreview, IRefProviderDeclaration, ISsrRenderChannel, TBindableType } from '@mosetta/runtime/client';
import type { Constructable, DiContainer } from '@mosetta/di';
import type { FC } from 'react';

export interface IWithComponent<T = {}> {
  readonly Component: FC<T>;
}

export interface IComponentSide<TSettings> extends IWithComponent {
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
export interface IEditorSide<TSettings = Record<string, unknown>> extends Partial<IWithComponent> {
  /** the form of an address's settings — the handler's placement on the site */
  readonly Endpoint?: FC;
  readonly preview?: TPreviewSpec;
  /**
   * DI services that arrange the SPECIMEN's environment so the LIVE component can render — a
   * seeded editing session, a canned data source. Registered into the preview application's
   * container before anything renders. A preview is the real component in an arranged world:
   * these mock its surroundings, never its markup.
   */
  readonly previewServices?: readonly Constructable[];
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
}

export function defineRootComponentSide(module: IRootComponentSide) {
  return module;
}

export function defineComponentSide<TSettings>(module: IComponentSide<TSettings>) {
  return module;
}

export function defineEditorSide<TSettings = Record<string, unknown>>(module: IEditorSide<TSettings>) {
  return module;
}

export function defineFallbackSide<TSettings>(module: IFallbackSide<TSettings>) {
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

