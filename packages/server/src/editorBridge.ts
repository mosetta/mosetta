// The EDITOR BRIDGE: the agent the editor gets INSIDE the preview realm.
//
// The editor draws its selection/hover overlay in its own document, over the canvas iframe — it
// never touches the previewed application's UI. But an overlay needs eyes: where every node
// actually sits on screen, and what the pointer is over. Those answers only exist inside the
// iframe, so a browser-only agent module rides into the preview tree and reports over a
// MessageChannel.
//
// The agent is attached HERE, in the preview branch of the render, and only when the canvas asks
// for it (`?isEditor` next to the preview token) — the plain preview URL stays shareable with
// observers and renders exactly what publishing would. The node is never stored: the draft on
// disk knows nothing about it.
//
// Discovery is a NAME CONVENTION for now. The render runtime must not depend on the editor
// package, and entity descriptors carry no capability declarations yet — once they do, this
// lookup becomes "the entity that declares itself a preview agent" and the constant below goes
// away. An application whose provider ships no agent (any production distributive) simply gets
// no attachment: the editor then works from the page tree alone.
import type { IPage } from './types';

const BRIDGE_ID_PREFIX = '_ns_distrojs-editor_t_component_n_previewBridge_v_';

/**
 * Reserved node id — outside the `node-<n>` space the editor allocates, so the attached node can
 * never collide with a real one, and the editor can tell it apart in the tree it gets back.
 */
export const EDITOR_BRIDGE_NODE_ID = '__distrojsEditorBridge';

/** the canvas asks for an editable preview; any value but an explicit denial counts */
export function isEditorPreviewRequest(url: URL): boolean {
  const value = url.searchParams.get('isEditor');
  return value !== null && value !== '0' && value !== 'false';
}

/** the agent's full id in the provider's catalog — the highest version offered, or null */
export function findEditorBridgeId(catalogIds: Iterable<string>): string | null {
  let found: string | null = null;
  for (const id of catalogIds) {
    if (id.startsWith(BRIDGE_ID_PREFIX) && (found === null || id > found)) found = id;
  }
  return found;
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
