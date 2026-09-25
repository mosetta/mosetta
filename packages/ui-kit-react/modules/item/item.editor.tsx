import { defineEditorModule } from '@distrojs/react';
import { useSettingsBinding, useSettingsDraft } from '@distrojs/react';
import { InlineField, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import '@distrojs/ui/inline-field.css';
import { IItemSettings } from './itemCommon';

export default defineEditorModule({
  // an item on its own is a bullet without a list — the specimen wraps it in one
  preview: {
    children: [{
      id: 'item-list',
      reference: '_ns_distrojs-ui_t_component_n_list_v_0_0_1',
      settings: { ordered: false },
      children: [{ id: 'item', reference: '_ns_distrojs-ui_t_component_n_item_v_0_0_1', settings: { text: 'List item' }, children: [] }],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<IItemSettings>();
    // linked to a provider (i18n)? the field shows it, and offers the link where one is reachable
    const binding = useSettingsBinding('text');
    return (
      <div className="dui-root">
        <Text size="sm">Text</Text>
        <InlineField value={draft.text}
                     binding={binding}
                     data-field="text"
                     focusOnMount
                     onValueChange={(text) => update({ text })} />
      </div>
    );
  },
});
