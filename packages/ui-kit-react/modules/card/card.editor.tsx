import { defineEditorModule, useThemeVariables } from '@mosetta/react';
import { useSettingsDraft } from '@mosetta/react';
import { FormLabel, Input, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { ICardSettings, CARD_PARTS } from './cardCommon';

// siblings of the SAME distribution at the SAME version — a preview tree names full references
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const BUTTON = '_ns_mosetta-ui_t_component_n_button_v_0_0_1';

export default defineEditorModule<ICardSettings>({
  // an empty card says nothing about being a container — the specimen fills both named slots
  preview: {
    children: [{
      id: 'card',
      reference: '_ns_mosetta-ui_t_component_n_card_v_0_0_1',
      settings: { title: 'Card', description: 'A short description under the title.' },
      children: [
        {
          id: 'card-content',
          reference: TEXT,
          settings: {
            text: 'Cards hold any blocks: this line is an ordinary Text placed into the default slot.',
            tone: 'default',
            size: 'default',
          },
          children: [],
        },
        {
          id: 'card-action',
          reference: BUTTON,
          slot: 'footer',
          settings: { text: 'Action', href: '', variant: 'default', size: 'default' },
          children: [],
        },
      ],
    }],
  },
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Without a description', settings: { description: '' } },
    {
      name: 'Text only',
      description: 'No action in the footer',
      settings: { title: 'Did you know?', description: '' },
      children: [{
        id: 'card-note',
        reference: TEXT,
        settings: { text: 'Present perfect links the past to now: *I have lost my keys* — they are still lost.', tone: 'default', size: 'default' },
        children: [],
      }],
    },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<ICardSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Title</FormLabel>
        <Input value={draft.title}
               data-field="title"
               onChange={(e) => update({ title: e.target.value })} />
        <FormLabel>Description</FormLabel>
        <Input value={draft.description}
               data-field="description"
               onChange={(e) => update({ description: e.target.value })} />
        <StylerForm variables={themeVariables}
                    parts={CARD_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
