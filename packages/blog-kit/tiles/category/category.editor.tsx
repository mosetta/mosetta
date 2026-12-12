import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { FormLabel, Input, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { CATEGORY_PARTS, CategoryFilter, ICategorySettings } from './categoryCommon';

export default defineEditorSide({
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<ICategorySettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Label</FormLabel>
        <Input value={draft.label}
               data-field="label"
               onChange={(e) => update({ label: e.target.value })} />
        <FormLabel>Key — what the articles name as their category</FormLabel>
        <Input value={draft.key}
               data-field="key"
               placeholder="empty: every article"
               onChange={(e) => update({ key: CategoryFilter.normalizeKey(e.target.value) })} />
        <StylerForm variables={themeVariables}
                    parts={CATEGORY_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
