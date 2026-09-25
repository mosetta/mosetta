// Settings form facet (node-settings model): reads/writes the inspector host's draft via
// useSettingsDraft — never touches the content API itself.
import { defineEditorModule } from '@distrojs/react';
import { useSettingsBinding, useSettingsDraft } from '@distrojs/react';
import { editorForm, InlineField, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import '@distrojs/ui/inline-field.css';
import { IHeadingSettings } from './headingCommon';

const LEVELS = [1, 2, 3, 4] as const;

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IHeadingSettings>();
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
        <Text size="sm">Level</Text>
        <select className={editorForm.field}
                data-field="level"
                value={draft.level}
                onChange={(e) => update({ level: Number(e.target.value) as IHeadingSettings['level'] })}>
          {LEVELS.map((l) => <option key={l}
                                     value={l}>H{l}</option>)}
        </select>
      </div>
    );
  },
});
