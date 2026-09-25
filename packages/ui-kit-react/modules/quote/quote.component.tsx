// A quotation: a container whose child blocks (usually Text) are the quoted words, with an
// optional attribution line.
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useSettings } from '@distrojs/react';
import { Blockquote } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import { IQuoteSettings } from './quoteCommon';

export default defineComponentModule<IQuoteSettings>({
  Component() {
    const { cite } = useSettings<IQuoteSettings>();
    const children = useChildren({ max: 'many' });
    return <Blockquote className="dui-root"
                       cite={cite || undefined}>{children}</Blockquote>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['cite'],
  defaultSettings() {
    return { cite: '' };
  },
});
