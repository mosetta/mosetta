import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { StylerForm, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { ISectionSettings, SECTION_PARTS } from './sectionCommon';

/** siblings of the SAME distribution at the SAME version — a preview tree names full references */
const UI = (name: string) => `_ns_mosetta-ui_t_component_n_${name}_v_0_0_1`;

export default defineEditorModule<ISectionSettings>({
  // an empty band says nothing — the specimen is a band with a heading and a line in its column
  preview: {
    children: [{
      id: 'section',
      reference: UI('section'),
      settings: {},
      children: [
        { id: 'section-heading', reference: UI('heading'), settings: { text: 'A section', level: 2 }, children: [] },
        { id: 'section-text', reference: UI('text'), settings: { text: 'Sections stack down the page, each with a background of its own.', tone: 'muted', size: 'default' }, children: [] },
      ],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<ISectionSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <Text size="sm"
              tone="muted">A band across the page with the content in a column; put blocks inside it.</Text>
        <StylerForm variables={themeVariables}
                    parts={SECTION_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
