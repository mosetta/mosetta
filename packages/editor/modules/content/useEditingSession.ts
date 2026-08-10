// Shared by the workbench's smart widgets (bundled per module — the SESSION instance is shared via
// DI, and the EditingSession class itself lives in the shared @distrojs/content dependency artifact).
//
// Touching the session also brings its AUTOSAVE, CONFLICT interceptor, HOTKEYS and CLIPBOARD into
// being. All are properties of the workbench rather than of any panel: whichever widget renders
// first creates them, the rest just poke at them, and closing a panel takes nothing with it.
import { useDi } from '@distrojs/react';
import { useSyncExternalStore } from 'react';
import { useComponent } from '@distrojs/react';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { EditingSession, ensureEditingSession, IEditingState } from '@distrojs/content';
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
