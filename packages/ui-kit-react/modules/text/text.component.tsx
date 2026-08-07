import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react/hooks';
import { Text } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import { ITextSettings } from './textCommon';

export default defineComponentModule<ITextSettings>({
  Component() {
    const { text, tone, size } = useSettings<ITextSettings>();
    return <Text className="dui-root"
                 tone={tone}
                 size={size}>{text}</Text>;
  },
  defaultSettings() {
    return {
      text: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.',
      tone: 'default',
      size: 'default',
    };
  },
});
