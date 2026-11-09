/**
 * @doc Heading
 *
 * One line of words at one of four levels: 1 is the page's title (one per page), 2 a section,
 * 3 and 4 smaller parts. The words take a text's inline marks — **bold**, *italic*, `code`,
 * [link](url) — and may be a translation reference, so a site in several languages shows the
 * heading in the reader's language. It holds no other blocks.
 */

/**
 * @topic Restyling
 *
 * The author restyles the heading through its one part, `root` — the whole heading: font, size,
 * colour, spacing, per state (as it is, hovered, on a phone). Colours and fonts come from the
 * theme around it unless overridden, so a heading follows the site's theme by default.
 */

/**
 * @pitfall One title per page
 *
 * Search engines and screen readers expect one level-1 heading per page. Give the page's title
 * level 1 and every section level 2 — the block does not enforce it, a page may carry several.
 */

// Declarative ui node: content comes from node.settings, no events/bindings.
import { defineComponentSide, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { Heading, Inline } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/inline.css';
import { IHeadingSettings } from './headingCommon';

export default defineComponentSide<IHeadingSettings>({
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
