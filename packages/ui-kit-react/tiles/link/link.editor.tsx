import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { editorForm, FormLabel, Input, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { ILinkSettings, LINK_PARTS } from './linkCommon';

export default defineEditorSide<ILinkSettings>({
  preview: 'self',
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'New tab', description: 'Leaves the site in a tab of its own', settings: { text: 'Documentation ↗', href: 'https://example.com', newTab: true } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<ILinkSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Text</FormLabel>
        <Input value={draft.text}
               data-field="text"
               onChange={(e) => update({ text: e.target.value })} />
        <FormLabel>Address</FormLabel>
        <Input value={draft.href}
               data-field="href"
               placeholder="/blog or https://…"
               onChange={(e) => update({ href: e.target.value })} />
        <FormLabel>Language of the page it leads to</FormLabel>
        <Input value={draft.language ?? ''}
               data-field="language"
               placeholder="empty: the reader's language"
               onChange={(e) => update({ language: e.target.value.trim().toLowerCase() })} />
        <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
          <input type="checkbox"
                 data-field="newTab"
                 checked={draft.newTab === true}
                 onChange={(e) => update({ newTab: e.target.checked })} />
          Open in a new tab
        </label>
        <FormLabel>Current when the reader is on</FormLabel>
        <select className={editorForm.select}
                data-field="currentWhen"
                value={draft.currentWhen ?? 'exact'}
                onChange={(e) => update({ currentWhen: e.target.value as ILinkSettings['currentWhen'] })}>
          <option value="exact">exactly this address</option>
          <option value="prefix">this address or anything under it</option>
          <option value="never">never mark it current</option>
        </select>
        <StylerForm variables={themeVariables}
                    parts={LINK_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
