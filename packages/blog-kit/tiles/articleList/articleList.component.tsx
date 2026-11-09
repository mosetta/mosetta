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

// The list of articles. The block renders ONLY what the server put into its settings: the route
// strategy fills `entries` from the route table and the pages' metadata before every render,
// so a public page makes no request of its own (it may be served through a foreign proxy). At
// render it narrows them to the category the reader chose (`?category=`), caps them, and leads
// each to its article in the reader's language.
import { defineComponentSide, Link, useHrefBuilder, useIsPreviewMode, useLanguages, useRoute, useSettings, useShippedSettings, useStyler } from '@mosetta/react';
import { entryIn, IArticleListSettings } from './articleListCommon';
import './articleList.styles.css';

const formatDate = (iso: string, lang: string): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleDateString(lang, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  } catch {
    return iso;
  }
};

// a cover address as a css url — only an https (or site) address, quotes escaped
const cssUrl = (src: string): string | undefined => (/^(https:\/\/|\/)[^\s"'()\\]+$/.test(src) ? `url("${src}")` : undefined);

export default defineComponentSide<IArticleListSettings>({
  Component() {
    const styler = useStyler();
    const { entries = [], prefix, limit, readMore, showDate, coverBackdrop, filterByCategory } = useSettings<IArticleListSettings>();
    const route = useRoute();
    const preview = useIsPreviewMode();
    const lang = useLanguages().current;
    const hrefOf = useHrefBuilder();
    // a reader gets the words of their language only; the editor's preview switches languages live
    useShippedSettings<IArticleListSettings>((settings) => (preview ? settings : { ...settings, entries: (settings.entries ?? []).map((e) => entryIn(e, lang)) }));
    const category = filterByCategory !== false ? route?.search?.category ?? '' : '';
    const shown = entries
      .map((e) => entryIn(e, lang))
      .filter((e) => !category || e.category === category)
      .slice(0, limit > 0 ? limit : entries.length);
    if (!shown.length) {
      // nothing to show: the author sees a hint in the preview, a visitor sees nothing
      return preview ? <div className="blog-list blog-list--empty">No published articles under {prefix}{category ? ` in “${category}”` : ''} yet</div> : null;
    }
    return (
      <ul {...styler.part('root')}
          className="blog-list">
        {shown.map((e) => {
          const href = hrefOf(e.pattern);
          const backdrop = coverBackdrop !== false ? cssUrl(e.image) : undefined;
          return (
            <li key={e.name}
                {...styler.part('card')}
                className="blog-card">
              {e.image ? (
                <Link {...styler.part('cover')}
                      href={href}
                      tabIndex={-1}
                      className="blog-card__cover"
                      data-backdrop={backdrop ? '' : undefined}
                      style={backdrop ? { ['--blog-cover' as string]: backdrop } : undefined}>
                  <img {...styler.part('image')}
                       className="blog-card__image"
                       src={e.image}
                       alt=""
                       loading="lazy" />
                </Link>
              ) : null}
              <div {...styler.part('body')}
                   className="blog-card__body">
                <Link {...styler.part('title')}
                      href={href}
                      className="blog-card__title">{e.title}</Link>
                {showDate !== false && e.date ? <time {...styler.part('date')}
                                                      className="blog-card__date"
                                                      dateTime={e.date}>{formatDate(e.date, lang)}</time> : null}
                {e.description ? <p {...styler.part('description')}
                                    className="blog-card__description">{e.description}</p> : null}
                {readMore ? <Link {...styler.part('more')}
                                  href={href}
                                  className="blog-card__more">{readMore}</Link> : null}
              </div>
            </li>
          );
        })}
      </ul>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { readMore: 'text' },
  defaultSettings() {
    return { prefix: '/blog/', limit: 50, readMore: 'Read more →', showDate: true, coverBackdrop: true, filterByCategory: true };
  },
});
