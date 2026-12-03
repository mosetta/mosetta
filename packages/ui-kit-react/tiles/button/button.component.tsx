/**
 * @doc Button
 *
 * A word or two on a button that lead to an address when clicked: a page of this site, an address
 * outside it, or a part of the page. The words are plain text and may be a translation reference,
 * so a site in several languages shows the button in the reader's language. Six looks and three
 * sizes set its weight on the page, from the filled primary action to a quiet ghost. It holds no
 * other blocks; its colours and corners come from the theme around it.
 */

/**
 * @topic Where it leads
 *
 * `href` is taken as written: `/pricing` opens that page of the site, `https://example.com` leaves
 * the site, `#prices` scrolls to a part of the page. Unlike a {@link link}, the button does not put
 * the reader's language into a path of the site and never marks itself current — a menu is made of
 * links, a button is for the one action of a section. An empty `href` renders a button that leads
 * nowhere: it looks the same and does nothing when clicked.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the whole button: font, colours, padding and radius, per state (as it is,
 * under the pointer, on a narrow screen). `variant` and `size` set the base look; a style on top
 * overrides it. The primary fill, the text on it, the secondary fill and the corner radius are the
 * theme's roles, so a button follows the site's theme unless restyled.
 */

/**
 * @example Live preview
 *
 * Try changing `text`, `variant` (`default`, `secondary`, `outline`, `ghost`, `destructive`,
 * `link`), or `size` (`sm`, `default`, `lg`) in **Live Props** to re-render the real `@mosetta/ui-kit-react/button`
 * tile without rebuilding the docs site.
 *
 * @preview @mosetta/ui-kit-react/button | Interactive Button Tile | {"text":"Explore Mosetta","href":"#","variant":"default","size":"default"}
 *
 * @callout tip | Theme-aware by default | Button colors and border radius inherit from the active site theme unless overridden via `styles`.
 */

/**
 * @pitfall It leads, it does not act
 *
 * The block renders a link styled as a button. It submits no form and runs no action of its own:
 * all that happens on a click is that the browser goes to `href`. For a form or an action, use a
 * block made for it.
 */

// Declarative button node: renders an ANCHOR styled via buttonVariants — the v0 behavior model is
// navigation-from-settings only; event/action wiring is a future extension.
import { defineComponentSide, Link, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { buttonVariants, ClassNames } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/button.css';
import { IButtonSettings } from './buttonCommon';

export default defineComponentSide<IButtonSettings>({
  Component() {
    const styler = useStyler();
    const { text, href, variant, size } = useSettings<IButtonSettings>();
    const className = ClassNames.join('dui-root', buttonVariants({ variant, size }));
    // a button with an address moves in place; one without stays an anchor without one
    if (!href) {
      return (
        <a {...styler.part('root')}
           className={className}>
          {text}
        </a>
      );
    }
    return (
      <Link {...styler.part('root')}
            href={href}
            className={className}>
        {text}
      </Link>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return { text: 'Button', href: '', variant: 'default', size: 'default' };
  },
});
