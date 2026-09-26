import { defineEditorModule } from '@distrojs/react';
import { useSettingsDraft } from '@distrojs/react';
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
    return (
      <div className="dui-root">
        <Text size="sm">Text</Text>
        <InlineField value={draft.text}
                     data-field="text"
                     focusOnMount
                     onValueChange={(text) => update({ text })} />
        <Text size="sm">Tone</Text>
        <select className={editorForm.select}
                data-field="tone"
                value={draft.tone}
                onChange={(e) => update({ tone: e.target.value as ITextSettings['tone'] })}>
          {(['default', 'muted', 'destructive'] as const).map((t) => <option key={t}
                                                                             value={t}>{t}</option>)}
        </select>
        <Text size="sm">Size</Text>
        <select className={editorForm.select}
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
