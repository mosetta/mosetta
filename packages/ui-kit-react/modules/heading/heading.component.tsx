// Declarative ui node: content comes from node.settings, no events/bindings.
import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react/hooks';
import { Heading } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import { IHeadingSettings } from './headingCommon';

export default defineComponentModule<IHeadingSettings>({
  Component() {
    const { text, level } = useSettings<IHeadingSettings>();
    return <Heading className="dui-root"
                    level={level}>{text}</Heading>;
  },
  defaultSettings() {
    return { text: 'Heading', level: 2 };
  },
});
