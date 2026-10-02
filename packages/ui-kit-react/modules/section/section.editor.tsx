import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { FormLabel, StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { ISectionSettings, SECTION_PARTS } from './sectionCommon';

export default defineEditorModule({
  preview: 'self',
  Component() {
    const { draft, update } = useSettingsDraft<ISectionSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <Text size="sm"
              tone="muted">A band across the page with the content in a column; put blocks inside it.</Text>
        <FormLabel>Styles</FormLabel>
        <StylerForm variables={themeVariables}
                    parts={SECTION_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
