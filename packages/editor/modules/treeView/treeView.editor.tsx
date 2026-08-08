import { defineEditorModule } from '@distrojs/react';
import { PreviewEditingSession } from '../content/previewEnvironment';

export default defineEditorModule({
  // the REAL panel is the preview: its environment is arranged — a session seeded with a small
  // page to outline — and the component itself never knows it is being looked at
  preview: 'self',
  previewServices: [PreviewEditingSession],
  Component() {
    return <div data-no-settings>This panel has no settings.</div>;
  },
});
