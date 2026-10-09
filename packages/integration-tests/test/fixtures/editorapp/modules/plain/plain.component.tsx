import { defineComponentModule } from '@mosetta/react';

// a block with NO editor facet: ui like any other, so the picker offers it — but a preview is
// DECLARED by the editor facet, and this block declares nothing, so holding its row shows nothing
export default defineComponentModule({
  Component() {
    return <div>plain block</div>;
  },
  defaultSettings() {
    return {};
  },
});
