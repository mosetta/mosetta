import { defineComponentModule, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { Inline, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/inline.css';
import { ITextSettings } from './textCommon';

// A paragraph. Its string carries the inline grammar (**bold**, *italic*, `code`, [link](url))
// — the one place writing lives inside composition.
export default defineComponentModule<ITextSettings>({
  Component() {
    const styler = useStyler();
    const { text, tone, size } = useSettings<ITextSettings>();
    return <Text {...styler.part('root')}
                 className="dui-root"
                 tone={tone}
                 size={size}><Inline text={text} /></Text>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return {
      text: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.',
      tone: 'default',
      size: 'default',
    };
  },
});
