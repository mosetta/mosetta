import { defineEditorSide } from '@mosetta/react/editor';

export default defineEditorSide({
  // standalone — with no error to report — the fallback shows its reporting box as-is: an honest
  // specimen of what a failed block will look like on this app's pages
  preview: 'self',
  Component() {
    return <div data-no-settings>This block has no settings.</div>;
  },
});
