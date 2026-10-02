import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { FormLabel, InlineField, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import '@mosetta/ui/inline-field.css';
import { IItemSettings, ITEM_PARTS } from './itemCommon';

export default defineEditorModule({
  // an item on its own is a bullet without a list — the specimen wraps it in one
  preview: {
    children: [{
      id: 'item-list',
      reference: '_ns_mosetta-ui_t_component_n_list_v_0_0_1',
      settings: { ordered: false },
      children: [{ id: 'item', reference: '_ns_mosetta-ui_t_component_n_item_v_0_0_1', settings: { text: 'List item' }, children: [] }],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<IItemSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Text</FormLabel>
        <InlineField value={draft.text}
                     minRows={3}
                     data-field="text"
                     focusOnMount
                     onValueChange={(text) => update({ text })} />
        <FormLabel>Styles</FormLabel>
        <StylerForm variables={themeVariables}
                    parts={ITEM_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
