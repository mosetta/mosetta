/**
 * @doc Card
 *
 * A framed box with a title and a line of description over any blocks placed inside it, and an
 * optional row of blocks along its bottom — buttons, as a rule. The title and the description are
 * plain text and may be translation references, so a site in several languages shows them in the
 * reader's language. The frame, its background and its corners come from the theme around it.
 */

/**
 * @topic Slots
 *
 * The card has two places for child blocks. Blocks without a slot fill the body, under the header;
 * blocks placed in the `footer` slot form a row at the bottom. The footer renders only when it has
 * blocks, and the header only when there is a title or a description. Any block goes inside: a
 * {@link text}, an {@link image}, a {@link list}, a {@link stack} of several; a {@link button} in
 * the footer is the card's action.
 */

/**
 * @topic Restyling
 *
 * Six parts: `root` — the frame; `header`, `title` and `description` — the top; `content` — the
 * body around the child blocks; `footer` — the bottom row. Each takes its own font, colours,
 * spacing and borders, per state (as it is, under the pointer, on a narrow screen). The frame's
 * colour, the background and the corner radius are the theme's roles.
 */

/**
 * @example Live preview
 *
 * Edit `title` or `description` in **Live Props** to watch this `@mosetta/ui-kit-react/card` tile re-render
 * directly inside the documentation page.
 *
 * @preview @mosetta/ui-kit-react/card | Interactive Card Tile | {"title":"Autonomous Tile","description":"Versioned UI, Zod settings, and scoped CSS traveling together."}
 */

/**
 * @pitfall Sample words in the header
 *
 * A new card starts with "Card" and a sample line under it. Replace them or clear both: with no
 * title and no description the header disappears and the card is a plain framed body.
 */

// Card node: title/description from settings; tree children fill the NAMED slots
// 'default' (content) and 'footer' — the named-slots proof.
import { defineComponentSide, useStyler } from '@mosetta/react';
import { useChildren, useSettings } from '@mosetta/react';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/card.css';
import { ICardSettings } from './cardCommon';

export default defineComponentSide<ICardSettings>({
  Component() {
    const styler = useStyler();
    const { title, description } = useSettings<ICardSettings>();
    const content = useChildren({ max: 'many' });
    const footer = useChildren({ slot: 'footer', max: 'many' });
    return (
      <Card {...styler.part('root')}
            className="dui-root">
        {(title || description) ? (
          <CardHeader {...styler.part('header')}>
            {title ? <CardTitle {...styler.part('title')}>{title}</CardTitle> : null}
            {description ? <CardDescription {...styler.part('description')}>{description}</CardDescription> : null}
          </CardHeader>
        ) : null}
        <CardContent {...styler.part('content')}>{content}</CardContent>
        {footer.length ? <CardFooter {...styler.part('footer')}>{footer}</CardFooter> : null}
      </Card>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { title: 'text', description: 'text' },
  defaultSettings() {
    return { title: 'Card', description: 'A short description under the title.' };
  },
});
