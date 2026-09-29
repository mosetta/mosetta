import { defineEditorModule } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { Input, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { IArticleListSettings } from './articleListCommon';

export default defineEditorModule({
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IArticleListSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Articles under</Text>
        <Input value={draft.prefix}
               data-field="prefix"
               placeholder="/blog/"
               onChange={(e) => update({ prefix: e.target.value })} />
        <Text size="sm">At most</Text>
        <Input type="number"
               value={draft.limit}
               data-field="limit"
               min={1}
               onChange={(e) => update({ limit: Number(e.target.value) || 1 })} />
        <Text size="sm"
              tone="muted">Entries come from the published pages' own title, description, cover and date.</Text>
      </div>
    );
  },
});
