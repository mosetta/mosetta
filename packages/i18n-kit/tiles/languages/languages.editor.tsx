import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { editorForm, FormLabel, Input, StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { ILanguagesSettings, LANGUAGES_PARTS } from './languagesCommon';

export default defineEditorSide<ILanguagesSettings>({
  preview: 'self',
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Native names', description: 'Each language named in itself', settings: { names: 'native' } },
    { name: 'Separated by bars', settings: { separator: ' | ' } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<ILanguagesSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <Text size="sm"
              tone="muted">Every language of the project, each a link to this page in it. The languages come from the project's settings.</Text>
        <FormLabel>Name each language</FormLabel>
        <select className={editorForm.select}
                data-field="names"
                value={draft.names}
                onChange={(e) => update({ names: e.target.value as ILanguagesSettings['names'] })}>
          <option value="english">in English — Spanish, German</option>
          <option value="native">in itself — Español, Deutsch</option>
          <option value="reader">in the reader's language</option>
        </select>
        <FormLabel>Between the names</FormLabel>
        <Input value={draft.separator}
               data-field="separator"
               onChange={(e) => update({ separator: e.target.value })} />
        <StylerForm variables={themeVariables}
                    parts={LANGUAGES_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
