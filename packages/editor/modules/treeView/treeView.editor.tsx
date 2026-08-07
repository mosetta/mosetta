import { defineEditorModule } from '@distrojs/react';

export default defineEditorModule({
  // the panel itself is the preview: standalone — with no page open — it renders its empty
  // state, which is exactly what a hovering user needs to recognize it
  preview: 'self',
  Component() {
    return <div data-no-settings>This panel has no settings.</div>;
  },
});
