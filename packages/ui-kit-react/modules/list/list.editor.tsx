import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { editorForm, FormLabel, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IListSettings, LIST_PARTS } from './listCommon';

const ITEM = '_ns_mosetta-ui_t_component_n_item_v_0_0_1';
const item = (id: string, text: string) => ({ id, reference: ITEM, settings: { text }, children: [] });

export default defineEditorModule<IListSettings>({
  // an empty list renders as nothing — the specimen shows three items
  preview: {
    children: [{
      id: 'list',
      reference: '_ns_mosetta-ui_t_component_n_list_v_0_0_1',
      settings: { ordered: false },
      children: [
        item('list-1', 'A list is a block'),
        item('list-2', 'whose **items** are blocks too'),
        item('list-3', 'picked and moved like any other'),
      ],
    }],
  },
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Ordered', description: 'Numbered: for steps', settings: { ordered: true } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IListSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Kind</FormLabel>
        <select className={editorForm.select}
                data-field="ordered"
                value={draft.ordered ? 'ordered' : 'bulleted'}
                onChange={(e) => update({ ordered: e.target.value === 'ordered' })}>
          <option value="bulleted">bulleted</option>
          <option value="ordered">numbered</option>
        </select>
        <StylerForm variables={themeVariables}
                    parts={LIST_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
