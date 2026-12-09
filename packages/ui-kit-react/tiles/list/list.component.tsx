/**
 * @doc List
 *
 * A bulleted or numbered list whose entries are blocks: each {@link item} is one line, picked,
 * moved and edited like any block rather than typed into one field. The list holds the items and
 * draws the bullets or the numbers; it has no words of its own. Its text colour comes from the
 * theme around it.
 */

/**
 * @topic Items
 *
 * Put List item blocks inside, one per line; their order is the list's order, and a numbered list
 * counts them from 1. Only List items belong inside: the list is the list element itself, whose
 * valid children are list entries. For entries of several blocks each — a picture and a line —
 * use a {@link stack} per entry instead of a list.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the list: its indent, spacing and text colour, per state. The bullets take
 * the list's text colour.
 */

/**
 * @pitfall An empty list shows nothing
 *
 * A list without items renders as nothing on the page and in the canvas — no box, no hint. Give
 * it items or remove it.
 */

// A list is a container by the click model: its ITEMS are child blocks, not an array setting —
// each item is picked, moved and edited like any block.
import { defineComponentSide, useChildren, useIsPreviewMode, useSettings, useStyler } from '@mosetta/react';
import { List } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import { IListSettings } from './listCommon';

const PREVIEW_ITEMS = ['First list item', 'Second list item', 'Third list item'] as const;

function ListPreviewPlaceholder() {
  return (
    <>
      {PREVIEW_ITEMS.map((text) => <li key={text}>{text}</li>)}
    </>
  );
}

export default defineComponentSide<IListSettings>({
  Component() {
    const styler = useStyler();
    const { ordered } = useSettings<IListSettings>();
    const children = useChildren({ max: 'many' });
    const preview = useIsPreviewMode();
    const empty = !children || (Array.isArray(children) && children.length === 0);
    return <List {...styler.part('root')}
                 className="dui-root"
                 ordered={ordered}>{preview && empty ? <ListPreviewPlaceholder /> : children}</List>;
  },
  defaultSettings() {
    return { ordered: false };
  },
});
