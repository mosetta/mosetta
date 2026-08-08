// THE DRAFT the workbench exposes to hosted settings forms — registered in the WORKBENCH's own
// container under a named token; the form reads it through the parent-container door
// (PARENT_DI_TOKEN → SETTINGS_DRAFT_TOKEN). One store for the workbench's lifetime, reading
// whatever is selected when asked: selecting another node hands the same store a new subject,
// and a snapshot keeps its identity while nothing changed (the session's documents are
// immutable, so a node's settings object is exactly that).
import { DiContainer } from '@distrojs/di';
import { EditingSession, findNodeDoc } from '@distrojs/content';
import { SETTINGS_DRAFT_TOKEN } from '@distrojs/react/hooks';

/** the settings of a node that has none — one object, so a snapshot never changes identity */
const NO_SETTINGS: Record<string, unknown> = {};

/** brought into being on first use, like the session — it belongs to the workbench, not a panel */
export function ensureSettingsDraft(di: DiContainer, session: EditingSession): void {
  if (di.hasByToken(SETTINGS_DRAFT_TOKEN)) return;
  di.registerValueOfToken(SETTINGS_DRAFT_TOKEN, {
    snapshot: () => {
      const now = session.snapshot();
      const selected = now.doc && now.selectedNodeId ? findNodeDoc(now.doc, now.selectedNodeId) : null;
      return selected?.settings ?? NO_SETTINGS;
    },
    subscribe: session.subscribe,
    update: (patch: Record<string, unknown>) => {
      const selected = session.snapshot().selectedNodeId;
      if (selected) session.updateNodeSettings(selected, patch);
    },
  });
}
