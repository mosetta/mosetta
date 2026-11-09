/**
 * @doc Link
 *
 * A few words that lead to another page or address. A path of this site opens in the reader's
 * language — `/blog` read on a Russian page leads to `/ru/blog` — and in place, without a full
 * reload; an address outside the site, a `mailto:` or a part of the page is taken as written. The
 * link knows when the reader is already where it leads and marks itself current, which is how a
 * menu shows its active item. The words are plain text and may be a translation reference. It
 * holds no other blocks and takes the colour of the text around it, underlined.
 */

/**
 * @topic Current page
 *
 * `currentWhen` says when the link marks itself current: `exact` — on its own address only;
 * `prefix` — on its address and everything under it, so a "Blog" link stays current on every
 * post; `never`. Addresses outside the site and parts of the page are never current. A current
 * link carries `aria-current="page"`, and its `current` state in the styles — a colour, a weight,
 * an underline — is what a menu styles its active item with.
 */

/**
 * @topic Language
 *
 * `language` sends a path of this site to one of the site's languages whatever the reader's: a
 * language switcher is a row of links to the same page, one per language. Left empty, the link
 * keeps the reader's language. It does nothing for addresses outside the site.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the link, per state: as it is, under the pointer, current, on a narrow
 * screen. The theme gives it nothing of its own: it inherits the colour of the text around it.
 */

/**
 * @pitfall A link without an address
 *
 * An empty `href` renders the words underlined like a link, leading nowhere and never current.
 * A new link leads to `/`, the home page, until given an address.
 */

// Link node: a word or a few that lead somewhere. An address of this site leads to the reader's
// language (`/blog` read on a Russian page is `/ru/blog` — the platform places the language), and a
// link to where the reader is marks itself current (`aria-current`) — a menu styles its current
// item through the styler's "current" state.
import { defineComponentSide, Link, useHref, useIsCurrent, useSettings, useStyler } from '@mosetta/react';
import { ILinkSettings } from './linkCommon';
import './link.styles.css';

export default defineComponentSide<ILinkSettings>({
  Component() {
    const styler = useStyler();
    const { text, href, newTab, language, currentWhen } = useSettings<ILinkSettings>();
    const target = useHref(href || '/', language ? { lang: language } : undefined);
    const current = useIsCurrent(href || '/', { under: currentWhen === 'prefix' }) && currentWhen !== 'never';
    // a link with an address moves in place (ADR-0051); one without is a word in anchor's clothes
    if (!href) {
      return (
        <a {...styler.part('root')}
           className="ui-link">
          {text}
        </a>
      );
    }
    return (
      <Link {...styler.part('root')}
            className="ui-link"
            href={target}
            newTab={newTab}
            aria-current={current ? 'page' : undefined}>
        {text}
      </Link>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return { text: 'Link', href: '/', newTab: false, language: '', currentWhen: 'exact' };
  },
});
