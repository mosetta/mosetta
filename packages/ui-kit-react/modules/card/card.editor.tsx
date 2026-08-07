import { defineEditorModule } from '@distrojs/react';
import { useSettingsDraft } from '@distrojs/react/hooks';
import { Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { ICardSettings } from './cardCommon';

// siblings of the SAME distribution at the SAME version — a preview tree names full references
const TEXT = '_ns_distrojs-ui_t_component_n_text_v_0_0_1';
const BUTTON = '_ns_distrojs-ui_t_component_n_button_v_0_0_1';

export default defineEditorModule({
  // an empty card says nothing about being a container — the specimen fills both named slots
  preview: {
    children: [{
      id: 'card',
      reference: '_ns_distrojs-ui_t_component_n_card_v_0_0_1',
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
  Component() {
    const { draft, update } = useSettingsDraft<ICardSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Title</Text>
        <Input value={draft.title}
               data-field="title"
               onChange={(e) => update({ title: e.target.value })} />
        <Text size="sm">Description</Text>
        <Input value={draft.description}
               data-field="description"
               onChange={(e) => update({ description: e.target.value })} />
      </div>
    );
  },
});
