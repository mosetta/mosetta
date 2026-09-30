import { defineEditorModule } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { editorForm, Input, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import { IThemeSettings } from './themeCommon';

const HEX = /^#[0-9a-f]{6}$/i;

export default defineEditorModule({
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IThemeSettings>();
    const colors = draft.colors ?? [];
    const fonts = draft.fonts ?? [];
    const setColor = (i: number, patch: Partial<IThemeSettings['colors'][number]>) => update({ colors: colors.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
    const setFont = (i: number, patch: Partial<IThemeSettings['fonts'][number]>) => update({ fonts: fonts.map((f, j) => (j === i ? { ...f, ...patch } : f)) });
    return (
      <div className="dui-root">
        <Text size="sm">Colours — used as var(--theme-color-name)</Text>
        {colors.map((c, i) => (
          <div key={i}
               className={editorForm.row}>
            <Input value={c.name}
                   aria-label="Colour name"
                   data-field={`colors.${i}.name`}
                   onChange={(e) => setColor(i, { name: e.target.value.toLowerCase() })} />
            <input type="color"
                   aria-label={`${c.name} colour`}
                   value={HEX.test(c.value) ? c.value : '#000000'}
                   onChange={(e) => setColor(i, { value: e.target.value })} />
            <Input value={c.value}
                   aria-label="Colour value"
                   data-field={`colors.${i}.value`}
                   onChange={(e) => setColor(i, { value: e.target.value })} />
            <button type="button"
                    className={editorForm.button}
                    aria-label={`Remove ${c.name}`}
                    onClick={() => update({ colors: colors.filter((_, j) => j !== i) })}>×</button>
          </div>
        ))}
        <button type="button"
                className={editorForm.button}
                data-action="add-color"
                onClick={() => update({ colors: [...colors, { name: `color${colors.length + 1}`, value: '#000000' }] })}>Add a colour</button>
        <Text size="sm">Fonts — used as var(--theme-font-name)</Text>
        {fonts.map((f, i) => (
          <div key={i}
               className={editorForm.row}>
            <Input value={f.name}
                   aria-label="Font name"
                   data-field={`fonts.${i}.name`}
                   onChange={(e) => setFont(i, { name: e.target.value.toLowerCase() })} />
            <Input value={f.family}
                   aria-label="Font family"
                   placeholder="Inter"
                   data-field={`fonts.${i}.family`}
                   onChange={(e) => setFont(i, { family: e.target.value })} />
            <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
              <input type="checkbox"
                     checked={f.google === true}
                     onChange={(e) => setFont(i, { google: e.target.checked })} />
              Google
            </label>
            <button type="button"
                    className={editorForm.button}
                    aria-label={`Remove ${f.name}`}
                    onClick={() => update({ fonts: fonts.filter((_, j) => j !== i) })}>×</button>
          </div>
        ))}
        <button type="button"
                className={editorForm.button}
                data-action="add-font"
                onClick={() => update({ fonts: [...fonts, { name: `font${fonts.length + 1}`, family: '', google: true }] })}>Add a font</button>
      </div>
    );
  },
});
