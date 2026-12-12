// Settings form facet (node-settings model): reads/writes the inspector host's draft via
// useSettingsDraft — never touches the content API itself.
import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { editorForm, FormLabel, InlineField, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import '@mosetta/ui/inline-field.css';
import { IHeadingSettings, HEADING_PARTS } from './headingCommon';

const LEVELS = [1, 2, 3, 4] as const;

export default defineEditorSide<IHeadingSettings>({
  // stands on its own with its default settings — the common preview says everything
  preview: 'self',
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Level 1', description: 'The page title — one per page', settings: { text: 'The page title', level: 1 } },
    { name: 'Level 3', settings: { text: 'A part of a section', level: 3 } },
    { name: 'Level 4', settings: { text: 'A small heading', level: 4 } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IHeadingSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Text</FormLabel>
        <InlineField value={draft.text}
                     minRows={2}
                     data-field="text"
                     focusOnMount
                     onValueChange={(text) => update({ text })} />
        <FormLabel>Level</FormLabel>
        <select className={editorForm.select}
                data-field="level"
                value={draft.level}
                onChange={(e) => update({ level: Number(e.target.value) as IHeadingSettings['level'] })}>
          {LEVELS.map((l) => <option key={l}
                                     value={l}>H{l}</option>)}
        </select>
        <StylerForm variables={themeVariables}
                    parts={HEADING_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
