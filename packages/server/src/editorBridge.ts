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
import type { IPage } from './types';

const COMPONENT_FACET = '_t_component_n_';

/**
 * Reserved id — outside the `node-<n>` space the editor allocates, so the attached node can never
 * collide with a real one, and the editor can tell it apart in the tree it gets back.
 */
export const EDITOR_BRIDGE_NODE_ID = '__distrojsEditorBridge';

/**
 * The agent this request asks for, or null. Anything the provider's catalog does not offer as a
 * component is ignored — including the plain case of no request at all.
 */
export function requestedEditorBridge(url: URL, catalog: Readonly<Record<string, unknown>>): string | null {
  const requested = url.searchParams.get('editorBridge');
  if (!requested || !requested.includes(COMPONENT_FACET)) return null;
  return requested in catalog ? requested : null;
}

/**
 * A copy of the draft with the agent attached as the root's last child. `ssr: false` keeps it out
 * of the server render entirely (the effective-ssr walk prunes the branch, so the module is not
 * even linked into the isolate) — the agent is browser-only by nature, and the client's hydration
 * gate fills the hole after mount.
 */
export function withEditorBridge(doc: IPage, bridgeId: string): IPage {
  const children = [...((doc.children as unknown[] | undefined) ?? [])];
  children.push({
    id: EDITOR_BRIDGE_NODE_ID,
    reference: bridgeId,
    settings: {},
    children: [],
    ssr: false,
  });
  return { ...doc, children };
}
