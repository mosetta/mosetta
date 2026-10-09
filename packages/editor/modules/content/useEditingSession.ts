// Shared by the workbench's smart widgets (bundled per module — the SESSION instance is shared via
// DI, and the EditingSession class itself lives in the shared @mosetta/content dependency artifact).
//
// Touching the session also brings its AUTOSAVE, CONFLICT interceptor, HOTKEYS and CLIPBOARD into
// being. All are properties of the workbench rather than of any panel: whichever widget renders
// first creates them, the rest just poke at them, and closing a panel takes nothing with it. (The
// open tabs and the address are the WORKSPACE's — the shell creates it before any canvas.)
import { useDi, useDiOptional } from '@mosetta/react';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useComponent } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { DOCK_TAB_TOKEN } from '@mosetta/ui';
import { EditingSession, editingSessionHubOf, ensureEditingSession, IEditingState } from '@mosetta/content';
import { ensureEditingAutosave } from './editingAutosave';
import { ensureEditingHotkeys } from './editingHotkeys';
import { ensureEditingClipboard } from './editingClipboard';
import { ensureEditingConflicts } from './editingConflicts';

export function useEditingSession(): { session: EditingSession; state: IEditingState } {
  const di = useDi(DI_CONTAINER_TOKEN);
  const session = ensureEditingSession(di);
  // the caller's own name carries the namespace and version the content server module lives under —
  // the one thing about a server action a container cannot work out for itself
  const reference = useComponent().reference;
  ensureEditingAutosave(di, session, reference);
  ensureEditingConflicts(di, session, reference);
  ensureEditingHotkeys(di, session);
  ensureEditingClipboard(di, session);
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  return { session, state };
}

/**
 * The view of editing anchored to the last SELECTION rather than to the active canvas: what the
 * settings panel (and the palette — an insert lands at the picked place) holds. Hover ACTIVATES
 * sessions, so the active facade changes under a pointer merely passing over another canvas —
 * this one switches only when a selection actually changes somewhere. Outside a hub-aware realm
 * it falls back to the plain shared session, like everything else.
 */
export function useSelectionEditingSession(): { session: EditingSession; state: IEditingState } {
  const di = useDi(DI_CONTAINER_TOKEN);
  const globalSession = ensureEditingSession(di);
  const reference = useComponent().reference;
  ensureEditingAutosave(di, globalSession, reference);
  ensureEditingConflicts(di, globalSession, reference);
  ensureEditingHotkeys(di, globalSession);
  ensureEditingClipboard(di, globalSession);
  const hub = editingSessionHubOf(di);
  const session = hub ? hub.selection : globalSession;
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  return { session, state };
}

/**
 * The CANVAS's view of editing: its OWN session, scoped to its tab (hub key = tab id) — every
 * other consumer holds the hub's `active` facade and follows whichever canvas the user last
 * touched. Binding ADOPTS the default session (work opened before any canvas existed rides
 * along); mount (of the tab in front), tab activation and `markInteractive` (a pointer inside
 * the canvas) make this canvas the active one. Outside a hub-aware realm (preview environments, no dock) everything
 * falls back to the plain shared session.
 */
export function useCanvasEditingSession(): {
  session: EditingSession;
  state: IEditingState;
  markInteractive: () => void;
  markHovered: () => void;
  markLeft: () => void;
} {
  const di = useDi(DI_CONTAINER_TOKEN);
  const reference = useComponent().reference;
  const globalSession = ensureEditingSession(di);
  // the services stay bound to the ACTIVE facade: hotkeys and clipboard belong to focus, and the
  // autosave/conflict pair capture their settle target per request (see editingAutosave)
  ensureEditingAutosave(di, globalSession, reference);
  ensureEditingConflicts(di, globalSession, reference);
  ensureEditingHotkeys(di, globalSession);
  ensureEditingClipboard(di, globalSession);
  const hub = editingSessionHubOf(di);
  const tab = useDiOptional(DOCK_TAB_TOKEN);
  const session = hub && tab ? hub.sessionFor(tab.id) : globalSession;
  useEffect(() => {
    if (!hub || !tab) return;
    // mounting activates — unless the host says the tab is behind another: a shell keeps every
    // tab's canvas mounted, and the last one to mount (modules load in their own time) must
    // not take the tree from the one in front
    if (tab.front?.() ?? true) hub.activate(tab.id);
    return tab.onDidActivate(() => hub.activate(tab.id));
  }, [hub, tab]);
  // ONE blue block per workspace: this canvas watches the selection anchor, and the moment the
  // anchor lives elsewhere (a pick happened in another canvas) it SURRENDERS its own blue
  // selection — quietly (retireSelection carries no act stamp), or the anchor would be stolen
  // right back by the surrender itself
  useEffect(() => {
    if (!hub || !tab) return;
    const surrender = (): void => {
      if (hub.anchorKey() !== tab.id) hub.peek(tab.id)?.retireSelection();
    };
    surrender();
    return hub.selection.subscribe(surrender);
  }, [hub, tab]);
  const markInteractive = useCallback(() => {
    if (hub && tab) hub.activate(tab.id);
  }, [hub, tab]);
  // the hover pair: pointing at this canvas BORROWS the focus (tree follows while it lasts),
  // leaving returns a still-borrowed focus to the selection anchor — at rest the tree shows
  // the canvas of the selected node, not the last one the pointer happened to cross
  const markHovered = useCallback(() => {
    if (hub && tab) hub.borrow(tab.id);
  }, [hub, tab]);
  const markLeft = useCallback(() => {
    if (hub && tab) hub.release(tab.id);
  }, [hub, tab]);
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  return { session, state, markInteractive, markHovered, markLeft };
}
