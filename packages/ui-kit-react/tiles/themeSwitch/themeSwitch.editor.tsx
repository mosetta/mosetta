import { defineEditorSide, useSettingsDraft, useThemeVariables } from '@mosetta/react/editor';
import { defaultThemeSettings } from '@mosetta/core/internal';
import { editorForm, FormLabel, Input, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IThemeSwitchSettings, THEME_SWITCH_PARTS } from './themeSwitchCommon';

/** siblings of the SAME distribution at the SAME version — a preview tree names full references */
const UI = (name: string) => `@mosetta/ui-kit-react@0.0.1/${name}`;

export default defineEditorSide<IThemeSwitchSettings>({
  // a switch outside a theme switches nothing: the specimen sits inside one
  preview: {
    children: [{
      id: 'switch-theme',
      reference: UI('theme'),
      settings: { ...defaultThemeSettings(), followSystem: false, storageKey: 'preview' },
      children: [{ id: 'switch', reference: UI('themeSwitch'), settings: { look: 'buttons', showSystem: true, systemLabel: 'System' }, children: [] }],
    }],
  },
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Toggle', description: 'One button that moves to the next theme', settings: { look: 'toggle' } },
    { name: 'Without “System”', settings: { showSystem: false } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IThemeSwitchSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Looks like</FormLabel>
        <select className={editorForm.select}
                data-field="look"
                value={draft.look ?? 'buttons'}
                onChange={(e) => update({ look: e.target.value === 'toggle' ? 'toggle' : 'buttons' })}>
          <option value="buttons">a button per theme</option>
          <option value="toggle">one button: the next theme</option>
        </select>
        <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
          <input type="checkbox"
                 data-field="showSystem"
                 checked={draft.showSystem !== false}
                 onChange={(e) => update({ showSystem: e.target.checked })} />
          Offer “as the system” (where the theme follows the system)
        </label>
        <FormLabel>Its label</FormLabel>
        <Input value={draft.systemLabel ?? ''}
               data-field="systemLabel"
               placeholder="System"
               onChange={(e) => update({ systemLabel: e.target.value })} />
        <StylerForm variables={themeVariables}
                    parts={THEME_SWITCH_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
