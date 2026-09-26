import { defineEditorModule } from '@distrojs/react';
import { useSettingsDraft } from '@distrojs/react';
import { editorForm, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { IListSettings } from './listCommon';

const ITEM = '_ns_distrojs-ui_t_component_n_item_v_0_0_1';
const item = (id: string, text: string) => ({ id, reference: ITEM, settings: { text }, children: [] });

export default defineEditorModule({
  // an empty list renders as nothing — the specimen shows three items
  preview: {
    children: [{
      id: 'list',
      reference: '_ns_distrojs-ui_t_component_n_list_v_0_0_1',
      settings: { ordered: false },
      children: [
        item('list-1', 'A list is a block'),
        item('list-2', 'whose **items** are blocks too'),
        item('list-3', 'picked and moved like any other'),
      ],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<IListSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Kind</Text>
        <select className={editorForm.select}
                data-field="ordered"
                value={draft.ordered ? 'ordered' : 'bulleted'}
                onChange={(e) => update({ ordered: e.target.value === 'ordered' })}>
          <option value="bulleted">bulleted</option>
          <option value="ordered">numbered</option>
        </select>
      </div>
    );
  },
});
