import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { Input, StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { ARTICLE_LIST_PARTS, IArticleListSettings } from './articleListCommon';

export default defineEditorModule({
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<IArticleListSettings>();
    const themeVariables = useThemeVariables();
    const flag = (key: 'showDate' | 'coverBackdrop' | 'filterByCategory', label: string) => (
      <label className="dui:flex dui:items-center dui:gap-2 dui:text-sm">
        <input type="checkbox"
               data-field={key}
               checked={draft[key] !== false}
               onChange={(e) => update({ [key]: e.target.checked })} />
        {label}
      </label>
    );
    return (
      <div className="dui-root">
        <Text size="sm">Articles under</Text>
        <Input value={draft.prefix}
               data-field="prefix"
               placeholder="/blog/"
               onChange={(e) => update({ prefix: e.target.value })} />
        <Text size="sm">At most</Text>
        <Input type="number"
               value={draft.limit}
               data-field="limit"
               min={1}
               onChange={(e) => update({ limit: Number(e.target.value) || 1 })} />
        <Text size="sm">The link under each card</Text>
        <Input value={draft.readMore ?? ''}
               data-field="readMore"
               placeholder="empty: no link"
               onChange={(e) => update({ readMore: e.target.value })} />
        {flag('showDate', 'Show the date')}
        {flag('coverBackdrop', 'Put the cover on a blurred copy of itself')}
        {flag('filterByCategory', 'Show only the category the reader chose (?category=)')}
        <Text size="sm"
              tone="muted">Entries come from the published pages' own title, description, cover, date and category.</Text>
        <Text size="sm">Styles</Text>
        <StylerForm variables={themeVariables}
                    parts={ARTICLE_LIST_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
