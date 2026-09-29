// One list item: a line with inline markup. Lives inside a List block.
import { defineComponentModule } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { Inline, ListItem } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/inline.css';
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
