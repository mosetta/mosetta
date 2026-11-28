/**
 * @doc Article list
 *
 * A list of article cards — cover, title, date, description and a "read more" link — for the
 * published pages under a route folder, newest first. It takes no children and holds no articles
 * of its own: before every render the server fills its `entries` from the site's published pages
 * under the folder, each card from its page's meta (title, description, cover image, date,
 * category), so a visitor's browser requests nothing. Place it on the blog's index page; a
 * {@link categories} row beside it narrows it to one category.
 */

/**
 * @topic The route folder
 *
 * `prefix` is a folder of the site's addresses: `/blog/` lists every published page whose address
 * starts with it — `/blog/my-first-post`, `/blog/2026/hello` — but not `/blog` itself, which is
 * where the list usually sits. A prefix without the closing slash gets one. The server hands over
 * up to 500 pages under the folder, sorted by their meta's `date` descending (two with one date,
 * by title), and the block then cuts the list to `limit` — `0` means every one it was given. A
 * page without a date sorts last; one without a title shows its name. Every published page under
 * the folder counts — one whose address carries a parameter (`/blog/{slug}`) too, and its link
 * leads nowhere — so keep such pages out of the folder.
 *
 * The list follows publishing: an article appears once its page is published and leaves when it
 * is unpublished; the page holding the list is not republished for it.
 */

/**
 * @topic Categories
 *
 * When the page's address carries `?category=<key>`, the list shows only the articles whose meta
 * names that category — exactly that key. A {@link category} link sets the parameter (an empty
 * key clears it), a {@link categories} row holds those links, and `filterByCategory` off makes
 * the list ignore the parameter. The server still hands over every article under the folder: the
 * narrowing happens in the block, so one page serves every category.
 */

/**
 * @topic The reader's language
 *
 * A site in several languages keeps an article's title and description per language in its
 * page's meta — the i18n block of the Languages palette fills them when it translates the page.
 * The list shows the reader's language where the article has it, the original otherwise, and
 * writes the date out in that language. A published page carries only the words of its reader's
 * language; the editor's preview keeps every language, so the author switches live. The "read
 * more" words may be a translation reference like any text.
 */

/**
 * @topic Restyling
 *
 * The author restyles the list through its parts: `root` (the list), `card`, `cover` (the link
 * around the picture), `image`, `body` (the text box), `title`, `date`, `description` and `more`
 * (the "read more" link). With `coverBackdrop` on, the cover sits on a blurred copy of itself
 * that fills the card's width — drawn only for an `https://` or a site address; off, the picture
 * is shown as it is. A card without a cover has no picture and no backdrop.
 */

import type { ReactElement } from 'react';
import { defineComponentSide, Link, useHrefBuilder, useIsPreviewMode, useLanguages, useRoute, useSettings, useShippedSettings, useStyler } from '@mosetta/react';
import { ArticleEntries } from './articleListCommon';
import type { IArticleListEntry, IArticleListSettings } from './articleListCommon';
import './articleList.styles.css';

interface IArticleCardProps {
  readonly entry: IArticleListEntry;
  readonly href: string;
  readonly lang: string;
  readonly readMore: string;
  readonly showDate: boolean;
  readonly coverBackdrop: boolean;
  readonly part: (name: string) => Record<string, unknown>;
}

function ArticleCard({ entry, href, lang, readMore, showDate, coverBackdrop, part }: IArticleCardProps): ReactElement {
  const backdrop = coverBackdrop ? ArticleEntries.backdropCssUrl(entry.image) : undefined;
  return (
    <li {...part('card')}
        className="blog-card">
      {entry.image ? (
        <Link {...part('cover')}
              href={href}
              tabIndex={-1}
              className="blog-card__cover"
              data-backdrop={backdrop ? '' : undefined}
              style={backdrop ? { ['--blog-cover' as string]: backdrop } : undefined}>
          <img {...part('image')}
               className="blog-card__image"
               src={entry.image}
               alt=""
               loading="lazy" />
        </Link>
      ) : null}
      <div {...part('body')}
           className="blog-card__body">
        <Link {...part('title')}
              href={href}
              className="blog-card__title">
          {entry.title}
        </Link>
        {showDate && entry.date ? (
          <time {...part('date')}
                className="blog-card__date"
                dateTime={entry.date}>
            {ArticleEntries.formatDate(entry.date, lang)}
          </time>
        ) : null}
        {entry.description ? (
          <p {...part('description')}
             className="blog-card__description">
            {entry.description}
          </p>
        ) : null}
        {readMore ? (
          <Link {...part('more')}
                href={href}
                className="blog-card__more">
            {readMore}
          </Link>
        ) : null}
      </div>
    </li>
  );
}

export default defineComponentSide<IArticleListSettings>({
  Component() {
    const styler = useStyler();
    const { entries = [], prefix, limit, readMore, showDate, coverBackdrop, filterByCategory } = useSettings<IArticleListSettings>();
    const route = useRoute();
    const preview = useIsPreviewMode();
    const lang = useLanguages().current;
    const hrefOf = useHrefBuilder();

    useShippedSettings<IArticleListSettings>((settings) => (
      preview
        ? settings
        : { ...settings, entries: (settings.entries ?? []).map((entry) => ArticleEntries.localize(entry, lang)) }
    ));

    const category = filterByCategory !== false ? route?.search?.category ?? '' : '';
    const shown = ArticleEntries.select({ entries, lang, category, limit });
    if (!shown.length) {
      return preview
        ? <div className="blog-list blog-list--empty">No published articles under {prefix}{category ? ` in “${category}”` : ''} yet</div>
        : null;
    }

    return (
      <ul {...styler.part('root')}
          className="blog-list">
        {shown.map((entry) => (
          <ArticleCard key={entry.name}
                       entry={entry}
                       href={hrefOf(entry.pattern)}
                       lang={lang}
                       readMore={readMore}
                       showDate={showDate !== false}
                       coverBackdrop={coverBackdrop !== false}
                       part={(name) => styler.part(name)} />
        ))}
      </ul>
    );
  },
  bindable: { readMore: 'text' },
  defaultSettings() {
    return { prefix: '/blog/', limit: 50, readMore: 'Read more →', showDate: true, coverBackdrop: true, filterByCategory: true };
  },
});
