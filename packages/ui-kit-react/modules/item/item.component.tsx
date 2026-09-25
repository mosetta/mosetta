// One list item: a line with inline markup. Lives inside a List block.
import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react';
import { Inline, ListItem } from '@distrojs/ui';
import '@distrojs/ui/base.css';
import '@distrojs/ui/typography.css';
import '@distrojs/ui/inline.css';
import { IItemSettings } from './itemCommon';

export default defineComponentModule<IItemSettings>({
  Component() {
    const { text } = useSettings<IItemSettings>();
    return <ListItem className="dui-root"><Inline text={text} /></ListItem>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['text'],
  defaultSettings() {
    return { text: 'List item' };
  },
});
