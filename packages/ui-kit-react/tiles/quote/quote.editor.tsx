import { defineEditorSide, useThemeVariables } from '@mosetta/react/editor';
import { useSettingsDraft } from '@mosetta/react/editor';
import { FormLabel, Input, StylerForm } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/input.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/form.css';
import '@mosetta/ui/styler.css';
import { IQuoteSettings, QUOTE_PARTS } from './quoteCommon';

export default defineEditorSide<IQuoteSettings>({
  // an empty quote renders as an empty bar — the specimen quotes a line
  preview: {
    children: [{
      id: 'quote',
      reference: '@mosetta/ui-kit-react@0.0.1/quote',
      settings: { cite: 'Someone' },
      children: [{
        id: 'quote-1',
        reference: '@mosetta/ui-kit-react@0.0.1/text',
        settings: { text: 'A quotation is a container: the quoted words are blocks of their own.', tone: 'default', size: 'default' },
        children: [],
      }],
    }],
  },
  // the block's states worth seeing side by side — its page in the workbench shows each live
  variants: [
    { name: 'Without attribution', settings: { cite: '' } },
  ],
  Component() {
    const { draft, update } = useSettingsDraft<IQuoteSettings>();
    const themeVariables = useThemeVariables();
    return (
      <div className="dui-root">
        <FormLabel>Attribution</FormLabel>
        <Input value={draft.cite}
               data-field="cite"
               placeholder="who said it (optional)"
               onChange={(e) => update({ cite: e.target.value })} />
        <StylerForm variables={themeVariables}
                    parts={QUOTE_PARTS}
                    value={draft.styles}
                    onChange={(styles) => update({ styles })} />
      </div>
    );
  },
});
