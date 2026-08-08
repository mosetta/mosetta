import { defineEditorModule } from '@distrojs/react';

export default defineEditorModule({
  // a service module previews as a card that says what it is FOR (the component branches on the
  // host's preview contract) — its working self renders nothing at all
  preview: 'self',
  Component() {
    return <div data-no-settings>This module has no settings.</div>;
  },
});
