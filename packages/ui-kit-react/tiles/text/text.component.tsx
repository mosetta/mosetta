/**
 * @doc Text
 *
 * One paragraph of words. Inside it the words take inline marks — **bold**, *italic*, `code`,
 * [link](url) — and nothing else: a heading, a picture or a list is a block of its own. The text
 * may be a translation reference, so a site in several languages shows the paragraph in the
 * reader's language. Three tones and three sizes set its voice, from a small muted caption to a
 * large lead paragraph. It holds no other blocks; its colour and font come from the theme around
 * it.
 */

/**
 * @topic Inline marks
 *
 * `**bold**`, `*italic*` (or `_italic_`), `` `code` `` and `[words](address)` — the address a web
 * address, a `mailto:`, a path of this site or `#part`; any other address renders as the words
 * alone. A mark that never closes is left as typed, and `\*`, `\_`, `\[` and `` \` `` write the
 * character itself. A line break inside the text is not kept: a new paragraph is a new Text block.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the paragraph: font, size, weight, colour, alignment and spacing, per state
 * (as it is, under the pointer, on a narrow screen). `tone` and `size` set the base; a style on top
 * overrides it. The colour and the body font are the theme's roles.
 */

import { defineComponentSide, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { Inline, Text } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/inline.css';
import { ITextSettings } from './textCommon';

// A paragraph. Its string carries the inline grammar (**bold**, *italic*, `code`, [link](url))
// — the one place writing lives inside composition.
export default defineComponentSide<ITextSettings>({
  Component() {
    const styler = useStyler();
    const { text, tone, size } = useSettings<ITextSettings>();
    return <Text {...styler.part('root')}
                 className="dui-root"
                 tone={tone}
                 size={size}><Inline text={text} /></Text>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return {
      text: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.',
      tone: 'default',
      size: 'default',
    };
  },
});
