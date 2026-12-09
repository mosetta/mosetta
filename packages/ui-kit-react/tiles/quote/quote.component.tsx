/**
 * @doc Quote
 *
 * A quotation: a bar down the left side with the quoted words inside, in italics, and an optional
 * attribution line under them. The words are child blocks — a {@link text} per paragraph, as a
 * rule — so a long quotation is several paragraphs, each edited on its own. The attribution is
 * plain text and may be a translation reference. The bar and the text take the theme's border and
 * secondary text colours.
 */

/**
 * @topic Children and attribution
 *
 * Place the quoted words inside as blocks; a {@link list} or a {@link heading} is as welcome as a
 * text. `cite` names who is quoted and renders as "— Name" under the blocks; empty, no line is
 * shown. An empty quote renders an empty bar — the editor's preview fills it with a line for that
 * reason.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the whole quotation: its bar is the left border, so `border` and `padding`
 * reshape it; `fontStyle` normal takes the italics off.
 */

// A quotation: a container whose child blocks (usually Text) are the quoted words, with an
// optional attribution line.
import { defineComponentSide, useChildren, useIsPreviewMode, useSettings, useStyler } from '@mosetta/react';
import { Blockquote } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import { IQuoteSettings } from './quoteCommon';

export default defineComponentSide<IQuoteSettings>({
  Component() {
    const styler = useStyler();
    const { cite } = useSettings<IQuoteSettings>();
    const children = useChildren({ max: 'many' });
    const preview = useIsPreviewMode();
    const empty = !children || (Array.isArray(children) && children.length === 0);
    return <Blockquote {...styler.part('root')}
                       className="dui-root"
                       cite={cite || undefined}>{preview && empty ? <p>Quoted text goes here.</p> : children}</Blockquote>;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { cite: 'text' },
  defaultSettings() {
    return { cite: '' };
  },
});
