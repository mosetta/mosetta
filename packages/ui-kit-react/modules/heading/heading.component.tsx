// Declarative ui node: content comes from node.settings, no events/bindings.
import { defineComponentModule, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { Heading, Inline } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/inline.css';
import { IHeadingSettings } from './headingCommon';

export default defineComponentModule<IHeadingSettings>({
  Component() {
    const styler = useStyler();
    const { text, level } = useSettings<IHeadingSettings>();
    return <Heading {...styler.part('root')}
                    className="dui-root"
                    level={level}><Inline text={text} /></Heading>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return { text: 'Heading', level: 2 };
  },
});
