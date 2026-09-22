import { defineEditorModule } from '@distrojs/react';
import { useSettingsDraft } from '@distrojs/react';
import { Input, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/input.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/form.css';
import { IQuoteSettings } from './quoteCommon';

export default defineEditorModule({
  // an empty quote renders as an empty bar — the specimen quotes a line
  preview: {
    children: [{
      id: 'quote',
      reference: '_ns_distrojs-ui_t_component_n_quote_v_0_0_1',
      settings: { cite: 'Someone' },
      children: [{
        id: 'quote-1',
        reference: '_ns_distrojs-ui_t_component_n_text_v_0_0_1',
        settings: { text: 'A quotation is a container: the quoted words are blocks of their own.', tone: 'default', size: 'default' },
        children: [],
      }],
    }],
  },
  Component() {
    const { draft, update } = useSettingsDraft<IQuoteSettings>();
    return (
      <div className="dui-root">
        <Text size="sm">Attribution</Text>
        <Input value={draft.cite}
               data-field="cite"
               placeholder="who said it (optional)"
               onChange={(e) => update({ cite: e.target.value })} />
      </div>
    );
  },
});
