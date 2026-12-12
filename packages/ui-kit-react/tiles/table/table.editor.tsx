import { defineEditorSide, useSettingsDraft, useThemeVariables } from '@mosetta/react/editor';
import { FormLabel, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { ITableSettings, TABLE_PARTS } from './tableCommon';
import './table.styles.css';

export default defineEditorSide<ITableSettings>({
  preview: 'self',
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Without a header row', settings: { header: false } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<ITableSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Rows — one per line, cells split by |</FormLabel>
        <textarea className="ui-table-editor__text"
                  data-field="text"
                  spellCheck={false}
                  value={draft.text ?? ''}
                  onChange={(e) => update({ text: e.target.value })} />
        <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
          <input type="checkbox"
                 data-field="header"
                 checked={draft.header !== false}
                 onChange={(e) => update({ header: e.target.checked })} />
          The first row names the columns
        </label>
        <StylerForm variables={themeVariables}
                    parts={TABLE_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
