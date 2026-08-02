// Shared by the workbench's smart widgets (bundled per module — the SESSION instance is shared via
// DI, and the EditingSession class itself lives in the shared @distrojs/content dependency artifact).
import { useDi } from '@distrojs/react/di';
import { useSyncExternalStore } from 'react';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { EditingSession, ensureEditingSession, IEditingState } from '@distrojs/content';

export function useEditingSession(): { session: EditingSession; state: IEditingState } {
  const di = useDi(DI_CONTAINER_TOKEN);
  const session = ensureEditingSession(di);
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  return { session, state };
}
