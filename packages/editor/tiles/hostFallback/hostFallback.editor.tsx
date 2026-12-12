import { defineEditorSide } from '@mosetta/react/editor';

export default defineEditorSide({
  // standalone — with no error to report — it renders its message box as-is: an honest specimen
  // of what a failed block will look like
  preview: 'self',
  Component() {
    return <div data-no-settings>This block has no settings.</div>;
  },
});
