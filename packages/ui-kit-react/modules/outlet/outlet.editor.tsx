import { defineEditorModule } from '@distrojs/react';
import { Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';

export default defineEditorModule({
  preview: 'self',
  Component() {
    return (
      <div className="dui-root">
        <Text size="sm"
              tone="muted">The outlet has no settings: put it where the page body belongs in a layout.</Text>
      </div>
    );
  },
});
