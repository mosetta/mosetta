import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { editorForm, FormLabel, Input, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { COLUMNS_PARTS, IColumnsSettings } from './columnsCommon';

/** a sibling of the SAME distribution at the SAME version — a preview tree names full references */
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const column = (id: string, text: string) => ({ id, reference: TEXT, settings: { text, tone: 'default', size: 'default' }, children: [] });

export default defineEditorModule<IColumnsSettings>({
  // empty columns render as nothing — the specimen fills two
  preview: {
    children: [{
      id: 'columns',
      reference: '_ns_mosetta-ui_t_component_n_columns_v_0_0_1',
      settings: { template: '1fr 1fr', gap: '32px', align: 'center', stackOnMobile: true },
      children: [column('columns-a', 'The first column.'), column('columns-b', 'The second one, as wide.')],
    }],
  },
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    {
      name: 'Wide and narrow',
      description: 'Content and a side note',
      settings: { template: '2fr 1fr', align: 'start' },
      children: [column('columns-main', 'The main column takes two parts of the width: the content goes here.'), column('columns-side', 'A side note.')],
    },
    {
      name: 'Three columns',
      settings: { template: '1fr 1fr 1fr', gap: '24px' },
      children: [column('columns-1', 'One.'), column('columns-2', 'Two.'), column('columns-3', 'Three.')],
    },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IColumnsSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Column widths</FormLabel>
        <Input value={draft.template}
               data-field="template"
               placeholder="1fr 1fr"
               onChange={(e) => update({ template: e.target.value })} />
        <FormLabel>Gap</FormLabel>
        <Input value={draft.gap}
               data-field="gap"
               placeholder="32px"
               onChange={(e) => update({ gap: e.target.value })} />
        <FormLabel>Align the columns</FormLabel>
        <select className={editorForm.select}
                data-field="align"
                value={draft.align}
                onChange={(e) => update({ align: e.target.value as IColumnsSettings['align'] })}>
          {(['start', 'center', 'end', 'stretch'] as const).map((a) => <option key={a}
                                                                               value={a}>{a}</option>)}
        </select>
        <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
          <input type="checkbox"
                 data-field="stackOnMobile"
                 checked={draft.stackOnMobile !== false}
                 onChange={(e) => update({ stackOnMobile: e.target.checked })} />
          One under another on a phone
        </label>
        <StylerForm variables={themeVariables}
                    parts={COLUMNS_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
