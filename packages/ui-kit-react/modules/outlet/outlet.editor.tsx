import { defineEditorModule } from '@mosetta/react';
import { Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';

export default defineEditorModule({
  preview: 'self',
  Component() {
    return (
      <div className="dui-root">
        <Text size="sm"
              tone="muted">The outlet has no settings: put it where the page’s own blocks belong in a prefab.</Text>
      </div>
    );
  },
});
