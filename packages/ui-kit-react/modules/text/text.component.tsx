import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react';
import { Inline, Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/inline.css';
import { ITextSettings } from './textCommon';

// A paragraph. Its string carries the inline grammar (**bold**, *italic*, `code`, [link](url))
// — the one place writing lives inside composition.
export default defineComponentModule<ITextSettings>({
  Component() {
    const { text, tone, size } = useSettings<ITextSettings>();
    return <Text className="dui-root"
                 tone={tone}
                 size={size}><Inline text={text} /></Text>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['text'],
  defaultSettings() {
    return {
      text: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.',
      tone: 'default',
      size: 'default',
    };
  },
});
