import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { CATEGORIES_PARTS, CATEGORY_REFERENCE, ICategoriesSettings } from './categoriesCommon';

const category = (id: string, label: string, key: string) => ({ id, reference: CATEGORY_REFERENCE, settings: { label, key }, children: [] });

export default defineEditorSide({
  // an empty list renders as nothing — the specimen shows a short one, "all" first
  preview: {
    children: [{
      id: 'categories',
      reference: '@mosetta/blog-kit@0.0.1/categories',
      settings: {},
      children: [category('all', 'All articles', ''), category('grammar', 'Grammar', 'grammar'), category('interviews', 'Interview tips', 'interviews')],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<ICategoriesSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <Text size="sm"
              tone="muted">Put a Category block inside for each category — and one with an empty key for everything.</Text>
        <StylerForm variables={themeVariables}
                    parts={CATEGORIES_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
