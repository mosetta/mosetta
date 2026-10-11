// A quotation: a container whose child blocks (usually Text) are the quoted words, with an
// optional attribution line.
import { defineComponentModule, useStyler } from '@mosetta/react';
import { useChildren, useSettings } from '@mosetta/react';
import { Blockquote } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import { IQuoteSettings } from './quoteCommon';

export default defineComponentModule<IQuoteSettings>({
  Component() {
    const styler = useStyler();
    const { cite } = useSettings<IQuoteSettings>();
    const children = useChildren({ max: 'many' });
    return <Blockquote {...styler.part('root')}
                       className="dui-root"
                       cite={cite || undefined}>{children}</Blockquote>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { cite: 'text' },
  defaultSettings() {
    return { cite: '' };
  },
});
