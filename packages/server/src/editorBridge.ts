// The EDITOR BRIDGE: the agent the editor gets INSIDE the preview realm.
//
// The editor draws its selection/hover overlay in its own document, over the canvas iframe — it
// never touches the previewed application's UI. But an overlay needs eyes: where every node
// actually sits on screen, and what the pointer is over. Those answers only exist inside the
// iframe, so a browser-only agent module rides into the preview tree and reports over a
// MessageChannel.
//
// The agent is attached HERE, in the preview branch of the render, and only when the canvas asks
// for it — by NAMING the module it wants in `?editorBridge=<full-id>`. That keeps the render
// runtime free of any knowledge about the editor: it does not know the agent's name, namespace or
// version, only how to attach what it was pointed at. The editor derives the id from its own
// module reference, so the agent that arrives is exactly the build that will talk to it — no
// version drift between the two halves of the protocol.
//
// A URL is untrusted input, so the request only picks WHICH entity, never introduces one: the id
// must be a component facet the provider actually offers. That bounds the attachment to code the
// application already ships. Once preview tokens are signed, the agent's id can ride inside the
// token instead, and even that choice stops being the URL's to make.
//
// A plain preview URL — the one shared with observers — names no agent and renders exactly what
// publishing would.
import { formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import type { IBlueprint } from './types';

/**
 * Reserved id — outside the `node-<n>` space the editor allocates, so the attached node can never
 * collide with a real one, and the editor can tell it apart in the tree it gets back.
 */
export const EDITOR_BRIDGE_NODE_ID = '__mosettaEditorBridge';

/**
 * The agent this request asks for, or null. Accepts both a blueprint ref (`<pkg>@<ver>/<tile>`)
 * and a full component tile id (`<pkg>@<ver>/<tile>/component`); anything the provider's catalog
 * does not offer as a component facet is ignored — including the plain case of no request at all.
 */
export function requestedEditorBridge(url: URL, catalog: Readonly<Record<string, unknown>>): string | null {
  const requested = url.searchParams.get('editorBridge');
  const parsed = requested ? parseBlueprintRef(requested) : null;
  if (!parsed || parsed.facet !== 'component' || parsed.version === 'live') return null;
  const canonical = formatTileId({ ...parsed, facet: 'component' });
  return canonical in catalog ? canonical : null;
}

/**
 * A copy of the draft with the agent attached as the root's last child. `ssr: false` keeps it out
 * of the server render entirely (the effective-ssr walk prunes the branch, so the module is not
 * even linked into the isolate) — the agent is browser-only by nature, and the client's hydration
 * gate fills the hole after mount.
 *
 * `disconnected` names the distributions the project disconnected: the agent stands in for their
 * blocks in every tree the editor sends it, as the server did in this one (editorStandIn).
 */
export function withEditorBridge(doc: IBlueprint, bridgeId: string, disconnected: readonly string[] = []): IBlueprint {
  const children = [...((doc.children as unknown[] | undefined) ?? [])];
  children.push({
    id: EDITOR_BRIDGE_NODE_ID,
    reference: bridgeId,
    settings: disconnected.length ? { disconnected } : {},
    children: [],
    ssr: false,
  });
  return { ...doc, children };
}

/**
 * What an EDITABLE preview shows where a block of a disconnected distribution stands: the agent's
 * own module, saying so — under the block's id, so the editor frames and selects it like the
 * block itself. Browser-only like the agent; what the block held goes with it.
 */
export function editorStandIn(bridgeId: string): (node: { id: string; reference: string; slot?: string }) => {
  id: string; reference: string; slot?: string; settings: Record<string, unknown>; children: []; ssr: false;
} {
  return (node) => ({
    id: node.id,
    reference: bridgeId,
    ...(node.slot !== undefined ? { slot: node.slot } : {}),
    settings: { standIn: node.reference },
    children: [],
    ssr: false,
  });
}
