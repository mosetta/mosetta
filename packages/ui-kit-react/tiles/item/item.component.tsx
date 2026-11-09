/**
 * @doc List item
 *
 * One line of a {@link list}: its words take a text's inline marks — **bold**, *italic*, `code`,
 * [link](url) — and may be a translation reference, so a site in several languages shows the line
 * in the reader's language. It belongs inside a List block and holds no other blocks; the bullet or
 * the number comes from the list around it.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the line: font, size, colour and spacing, per state. The text colour comes
 * from the theme around the list.
 */

/**
 * @pitfall An item outside a list
 *
 * On its own the item is a list entry without a list: no bullet, no indent, and markup that is not
 * valid. Place it inside a {@link list} — the editor's preview shows it inside one for that reason.
 */

// One list item: a line with inline markup. Lives inside a List block.
import { defineComponentSide, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { Inline, ListItem } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/inline.css';
import { IItemSettings } from './itemCommon';

export default defineComponentSide<IItemSettings>({
  Component() {
    const styler = useStyler();
    const { text } = useSettings<IItemSettings>();
    return <ListItem {...styler.part('root')}
                     className="dui-root"><Inline text={text} /></ListItem>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return { text: 'List item' };
  },
});
