import { defineEditorSide } from '@mosetta/react/editor';
import { Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';

export default defineEditorSide({
  Component() {
    return (
      <div className="dui-root">
        <Text size="sm"
              tone="muted">
          The updater draws nothing. It brings the framework of its version to this page: every block
          here runs on it, however old the framework each was built with. Remove it, and the page runs
          on the newest framework its own blocks were built with.
        </Text>
      </div>
    );
  },
});
