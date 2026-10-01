import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { editorForm, Input, StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { COLUMNS_PARTS, IColumnsSettings } from './columnsCommon';

export default defineEditorModule({
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IColumnsSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <Text size="sm">Column widths</Text>
        <Input value={draft.template}
               data-field="template"
               placeholder="1fr 1fr"
               onChange={(e) => update({ template: e.target.value })} />
        <Text size="sm">Gap</Text>
        <Input value={draft.gap}
               data-field="gap"
               placeholder="32px"
               onChange={(e) => update({ gap: e.target.value })} />
        <Text size="sm">Align the columns</Text>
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
        <Text size="sm">Styles</Text>
        <StylerForm variables={themeVariables}
                    parts={COLUMNS_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
