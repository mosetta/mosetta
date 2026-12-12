import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { editorForm, FormLabel, Input, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IButtonSettings, BUTTON_PARTS } from './buttonCommon';

export default defineEditorSide<IButtonSettings>({
  // stands on its own with its default settings — the common preview says everything
  preview: 'self',
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Secondary', settings: { text: 'Secondary', variant: 'secondary' } },
    { name: 'Outline', settings: { text: 'Outline', variant: 'outline' } },
    { name: 'Ghost', description: 'No frame until pointed at — for quiet actions', settings: { text: 'Ghost', variant: 'ghost' } },
    { name: 'Destructive', description: 'For an action that removes something', settings: { text: 'Delete', variant: 'destructive' } },
    { name: 'Link', description: 'Reads as a link, stands as a button', settings: { text: 'Read more', variant: 'link' } },
    { name: 'Small', settings: { text: 'Small', size: 'sm' } },
    { name: 'Large', settings: { text: 'Get started', size: 'lg' } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IButtonSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Text</FormLabel>
        <Input value={draft.text}
               data-field="text"
               onChange={(e) => update({ text: e.target.value })} />
        <FormLabel>Link (href)</FormLabel>
        <Input value={draft.href}
               data-field="href"
               onChange={(e) => update({ href: e.target.value })} />
        <FormLabel>Variant</FormLabel>
        <select className={editorForm.select}
                data-field="variant"
                value={draft.variant}
                onChange={(e) => update({ variant: e.target.value as IButtonSettings['variant'] })}>
          {(['default', 'secondary', 'destructive', 'outline', 'ghost', 'link'] as const)
            .map((v) => <option key={v}
                                value={v}>{v}</option>)}
        </select>
        <FormLabel>Size</FormLabel>
        <select className={editorForm.select}
                data-field="size"
                value={draft.size}
                onChange={(e) => update({ size: e.target.value as IButtonSettings['size'] })}>
          {(['default', 'sm', 'lg'] as const).map((s) => <option key={s}
                                                                 value={s}>{s}</option>)}
        </select>
        <StylerForm variables={themeVariables}
                    parts={BUTTON_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
