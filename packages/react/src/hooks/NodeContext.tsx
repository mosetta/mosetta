/**
 * @doc A block's settings and children
 *
 * What a block reads about the node it renders: `useSettings()` — the node's settings as the block
 * uses them (a setting that references a value another block hands out, such as a translation,
 * arrives as that value); `useRawSettings()` — the settings exactly as the page stores them;
 * `useChildren({ max })` — the blocks placed inside it, rendered; `useComponent()` — the block's
 * own tile reference; `useError()` — under a fallback, what the node's own render died of. A block
 * never receives these as props: the renderer keeps them per node, and a block re-reads them
 * exactly when the renderer renders it again.
 *
 * ![How PageManager, BlueprintNodeRenderer, isolated DI BlockScopes, and useChildren slots assemble a live React tree.](../../docs-assets/frontend-render-tree.jpg "Frontend Rendering Tree")
 */

/**
 * @topic Children and slots
 *
 * A block holds other blocks only where it calls `useChildren`. The call declares the place: its
 * `slot` (omitted — the default slot), how many blocks fit (`max`: a number or `'many'`) and how
 * many it needs to look right (`min`, default 0 — publishing warns below it). A second named slot
 * (`useChildren({ slot: 'footer', max: 'many' })`) is a second place. The editor offers an
 * insertion point exactly where a slot is rendered and while there is room — a slot exists when
 * the block renders it, not before. `useChildEntries()` gives every child with its node document,
 * for a block that manages its children rather than lays them out (tabs by name).
 */

/**
 * @pitfall Capacity is a declaration, not a filter
 *
 * Whatever the page holds in a slot is rendered as it is: `max` and `min` tell the editor what to
 * offer, they never drop content. A block that lowers its `max` in a new version still shows the
 * extra children a page placed under the old one — handle them, or move them in the editor
 * side's `upgrade` ({@link @mosetta/react/utils/definers#the-editor-side|the editor side}).
 */

/**
 * @pitfall Defaults are not merged
 *
 * `defaultSettings()` is copied into a node when the block is placed; nothing merges defaults
 * later. A node saved by an older version lacks the settings a newer version added, and a node
 * the editor never touched reads as `{}`. Read every setting defensively, or move old settings
 * with the editor side's `upgrade`.
 */

// THE node pointer — the second of the two contexts (with DI) that everything module-facing
// derives from. One provider per rendered node instead of a layer cake of six — and the pointer
// carries ONLY what never changes for a living node: its id (plus, under a fallback, the error).
//
// The node's DATA does not ride the context, and the reason is react's own mechanics: context
// propagation does not stop at a nested provider of the same context, so a pointer that carried
// the node document would re-render EVERY descendant module whenever an ancestor's document
// changed — an edited node's untouched sibling included, which is exactly what the renderer's
// memo economy exists to prevent. Per-node data lives in a DI-keyed store (nodeStatesOf) that
// the renderer writes as it walks: a component re-reads it exactly when the renderer re-rendered
// it — the memo path IS the subscription. The context never propagates at all.
import { ReactNode, useMemo, useSyncExternalStore } from 'react';
import type { ITileReference, IBlueprintNode } from '@mosetta/core';
import { DI_CONTAINER_TOKEN, DiContainer } from '@mosetta/di';
import { useDi } from './di';
import { ProvidedContext } from '../utils/ProvidedContext';
import { parseReference } from '../utils/tileReference';
import { previewSlots, slotKey, SlotMarker } from '../utils/previewSlots';
import { useResolvedSettings } from './useResolvedSettings';
import { ReactBindingError } from '../errors';

export interface IProvidedChild {
  readonly slot: string;
  readonly child: ReactNode;
}

export const DEFAULT_SLOT = 'default';

export interface IWithError {
  readonly error: Error;
}

/**
 * A place for children, as the module DECLARES it.
 *
 * Slots are not declared anywhere else on purpose: a slot exists exactly when the module renders
 * it, and not a moment earlier — that is what lets the editor offer an insertion point only where
 * one truly is. Capacity, though, the editor cannot observe: whether a place takes one child or
 * any number is knowledge only the module's author has. Hence the argument is REQUIRED.
 */
export interface IChildrenSlot {
  /** slot name; omitted → the default slot */
  readonly slot?: string;
  /**
   * How many children this place accepts — a number, or 'many' when unbounded. The editor offers
   * an insertion point while there is room. Spelled 'many' rather than Infinity because the value
   * travels to the editor as JSON, where Infinity does not survive.
   */
  readonly max: number | 'many';
  /** how many the module needs to look right; below it publishing warns. Default 0. */
  readonly min?: number;
  /**
   * How tall the editor's insertion marker should be here, in pixels. A hint, not a rule: it only
   * affects what the EDITOR sees (markers exist under preview alone), and it is worth setting when
   * the default block of a few pixels looks wrong in this particular place.
   */
  readonly markerHeight?: number;
}

export interface INodePointer {
  readonly id: string;
  /** present only under a fallback: what this node's own render died of */
  readonly error?: Error;
}

/** what the renderer knows about a node while it is on screen */
export interface INodeState {
  readonly node: IBlueprintNode;
  /** effective server-renderedness of this branch (SSR epic stage 4) */
  readonly ssrRendered: boolean;
  /** what the renderer rendered for this node's slots */
  readonly children: readonly IProvidedChild[];
}

// Keyed BY THE CONTAINER — one store per application, found without registering anything during
// render (a lazy WeakMap get is idempotent; a DI registration is not). Backed by a `Symbol.for`
// WeakMap so separately bundled `@mosetta/react` and `@mosetta/react/internal` / `/editor` / `/start`
// artifacts share the same per-container store without leaking state across containers.
const NODE_STATES_SYMBOL = Symbol.for('mosetta.react.nodeStates.v1');
type TNodeStatesMap = WeakMap<DiContainer, Map<string, INodeState>>;

function nodeStatesStore(): TNodeStatesMap {
  const host = globalThis as Record<symbol, TNodeStatesMap | undefined>;
  let store = host[NODE_STATES_SYMBOL];
  if (!store) {
    store = new WeakMap<DiContainer, Map<string, INodeState>>();
    host[NODE_STATES_SYMBOL] = store;
  }
  return store;
}

export function nodeStatesOf(di: DiContainer): Map<string, INodeState> {
  const store = nodeStatesStore();
  let states = store.get(di);
  if (!states) {
    states = new Map();
    store.set(di, states);
  }
  return states;
}

const NodeContext = new ProvidedContext<INodePointer>('node', { shared: true });

export const ProvideNode = NodeContext.Provide;

export const useNode = NodeContext.use;

/** the node a component renders in, or null outside a page's tree (a hosted mount, a tool) */
export const useNodeOptional = NodeContext.useOptional;

function useNodeState(): INodeState {
  const { id } = useNode();
  const di = useDi(DI_CONTAINER_TOKEN);
  const state = nodeStatesOf(di).get(id);
  if (!state) {
    throw new ReactBindingError({
      appErrorType: 'REACT_NODE_STATE_MISSING',
      message: `node "${id}" has a pointer but no state — was it rendered outside the tree renderer?`,
      details: { nodeId: id },
    });
  }
  return state;
}

export function useComponent(): { reference: ITileReference } {
  const reference = useNodeState().node.reference;
  return useMemo(() => ({ reference: parseReference(reference) }), [reference]);
}

// Node settings. NO merging with defaults here:
// defaultSettings() is an EDITOR-side seed copied into node.settings at insertion; what the tree
// carries is complete by contract. Absent settings (a node never touched by the editor) read as {}.
const NO_SETTINGS: Record<string, unknown> = Object.freeze({});

/**
 * The node's settings as the block uses them: a setting that REFERENCES a value another block
 * hands out (`{ "$ref": "i18n/k3" }`) arrives as that value — a block never sees the reference.
 */
export function useSettings<TSettings>(): TSettings {
  const { node } = useNodeState();
  return useResolvedSettings(node.id, (node.settings ?? NO_SETTINGS)) as TSettings;
}

/** the node's settings exactly as the document holds them — references unresolved */
export function useRawSettings<TSettings>(): TSettings {
  return (useNodeState().node.settings ?? NO_SETTINGS) as TSettings;
}

/** the error a fallback renders for; undefined everywhere outside a fallback */
export function useError(): Error | undefined {
  return useNode().error;
}

/**
 * The children placed into this slot. Whatever the document holds is rendered as is: `max` and
 * `min` are a declaration for the editor, never a filter — content is never silently dropped
 * because the code changed its mind about capacity.
 *
 * Under an armed preview the returned list ends with an invisible MARKER, which is how the editor
 * learns that this slot is being rendered at all (previewSlots). Everywhere else the list holds
 * the children and nothing more.
 */
/** a child as a HOST sees it: the node document beside the element the renderer made of it */
export interface IChildEntry {
  readonly node: IBlueprintNode;
  readonly child: ReactNode;
}

/**
 * EVERY child with its document — for hosts that manage content rather than lay it out (a dock
 * arranging tabs needs each child's identity and root reference, not a slot's worth of elements).
 * The arrays pair 1:1 by construction: the renderer builds the elements by mapping the docs.
 */
export function useChildEntries(): IChildEntry[] {
  const state = useNodeState();
  const docs = state.node.children ?? [];
  return state.children.map((provided, index) => ({ node: docs[index], child: provided.child }));
}

export function useChildren(place: IChildrenSlot): ReactNode[] {
  const slot = place.slot ?? DEFAULT_SLOT;
  const { id } = useNode();
  const provided = useNodeState().children;
  const armed = useSyncExternalStore(previewSlots.subscribeArmed, previewSlots.isArmed, previewSlots.neverArmed);
  const children = provided.filter((c) => c.slot === slot).map((c) => c.child);
  if (!armed) return children;
  return [
    ...children,
    <SlotMarker key={`__slot__${slotKey(id, slot)}`}
                ownerId={id}
                slot={slot}
                max={place.max}
                min={place.min ?? 0}
                filled={children.length}
                height={place.markerHeight} />,
  ];
}
