import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { editorForm, FormLabel, Input, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IButtonSettings, BUTTON_PARTS } from './buttonCommon';

export default defineEditorModule({
  // stands on its own with its default settings — the common preview says everything
  preview: 'self',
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
        <FormLabel>Styles</FormLabel>
        <StylerForm variables={themeVariables}
                    parts={BUTTON_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
