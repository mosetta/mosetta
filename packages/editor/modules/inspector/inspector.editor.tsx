import { defineEditorModule } from '@distrojs/react';
import { PreviewEditingSession } from '../content/previewEnvironment';

export default defineEditorModule({
  // the REAL panel is the preview: the seeded session holds a selected node (the canvas — no
  // editor facet), so the panel shows its true selected shape — the node id, the ssr toggle,
  // the no-form hint — without knowing it is being looked at
  preview: 'self',
  previewServices: [PreviewEditingSession],
  Component() {
    return <div data-no-settings>This panel has no settings.</div>;
  },
});
