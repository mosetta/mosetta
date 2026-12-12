import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { editorForm, FormLabel, InlineField, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import '@mosetta/ui/inline-field.css';
import { ITextSettings, TEXT_PARTS } from './textCommon';

export default defineEditorSide<ITextSettings>({
  // stands on its own with its default settings — the common preview says everything
  preview: 'self',
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Muted', description: 'For what is said aside: hints, captions', settings: { text: 'Prices include VAT.', tone: 'muted', size: 'sm' } },
    { name: 'Destructive', settings: { text: 'This cannot be undone.', tone: 'destructive' } },
    { name: 'Large', description: 'A lead paragraph', settings: { text: 'Learn to speak with confidence — one conversation at a time.', size: 'lg' } },
    { name: 'Inline markup', description: '**bold**, *italic*, `code` and [links](/) inside the text', settings: { text: 'Say **I have been** for an *experience*, and use `past simple` with a [finished time](/).' } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<ITextSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Text</FormLabel>
        <InlineField value={draft.text}
                     data-field="text"
                     focusOnMount
                     onValueChange={(text) => update({ text })} />
        <FormLabel>Tone</FormLabel>
        <select className={editorForm.select}
                data-field="tone"
                value={draft.tone}
                onChange={(e) => update({ tone: e.target.value as ITextSettings['tone'] })}>
          {(['default', 'muted', 'destructive'] as const).map((t) => <option key={t}
                                                                             value={t}>{t}</option>)}
        </select>
        <FormLabel>Size</FormLabel>
        <select className={editorForm.select}
                data-field="size"
                value={draft.size}
                onChange={(e) => update({ size: e.target.value as ITextSettings['size'] })}>
          {(['sm', 'default', 'lg'] as const).map((s) => <option key={s}
                                                                 value={s}>{s}</option>)}
        </select>
        <StylerForm variables={themeVariables}
                    parts={TEXT_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
