// The list of articles. The block renders ONLY what the server put into its settings: the route
// strategy fills `entries` from the route table and the pages' metadata before every render,
// so a public page makes no request of its own (it may be served through a foreign proxy). At
// render it narrows them to the category the reader chose (`?category=`), caps them, and leads
// each to its article in the reader's language.
import { defineComponentModule, Link, useHrefBuilder, useIsPreviewMode, useLanguages, useRoute, useSettings, useShippedSettings, useStyler } from '@mosetta/react';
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

export default defineComponentModule<IArticleListSettings>({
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
