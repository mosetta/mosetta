import { defineEditorModule } from '@distrojs/react';
import { DefaultPreviewComponent } from '@distrojs/react/tree';
import { useSettingsDraft } from '@distrojs/react/hooks';
import { Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { ICardSettings } from './cardCommon';

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  PreviewComponent: DefaultPreviewComponent,
  Component() {
    const { draft, update } = useSettingsDraft<ICardSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Title</Text>
        <Input value={draft.title}
               data-field="title"
               onChange={(e) => update({ title: e.target.value })} />
        <Text size="sm">Description</Text>
        <Input value={draft.description}
               data-field="description"
               onChange={(e) => update({ description: e.target.value })} />
      </div>
    );
  },
});
