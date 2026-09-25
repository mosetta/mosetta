import { defineEditorModule } from '@distrojs/react';
import { useSettingsBinding, useSettingsDraft } from '@distrojs/react';
import { editorForm, InlineField, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import '@distrojs/ui/inline-field.css';
import { ITextSettings } from './textCommon';

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<ITextSettings>();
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
        <Text size="sm">Tone</Text>
        <select className={editorForm.field}
                data-field="tone"
                value={draft.tone}
                onChange={(e) => update({ tone: e.target.value as ITextSettings['tone'] })}>
          {(['default', 'muted', 'destructive'] as const).map((t) => <option key={t}
                                                                             value={t}>{t}</option>)}
        </select>
        <Text size="sm">Size</Text>
        <select className={editorForm.field}
                data-field="size"
                value={draft.size}
                onChange={(e) => update({ size: e.target.value as ITextSettings['size'] })}>
          {(['sm', 'default', 'lg'] as const).map((s) => <option key={s}
                                                                 value={s}>{s}</option>)}
        </select>
      </div>
    );
  },
});
