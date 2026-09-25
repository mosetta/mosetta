// Declarative ui node: content comes from node.settings, no events/bindings.
import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react';
import { Heading, Inline } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/inline.css';
import { IHeadingSettings } from './headingCommon';

export default defineComponentModule<IHeadingSettings>({
  Component() {
    const { text, level } = useSettings<IHeadingSettings>();
    return <Heading className="dui-root"
                    level={level}><Inline text={text} /></Heading>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['text'],
  defaultSettings() {
    return { text: 'Heading', level: 2 };
  },
});
