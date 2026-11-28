/**
 * @doc Category
 *
 * One link of a {@link categories} row: this same page narrowed to one category — the address
 * with `?category=<key>` — marked current while that category is being read. The link keeps the
 * reader's language and the rest of the address's query, so switching categories loses nothing
 * else. The empty key is the "all" link: it removes the parameter and is current when the address
 * carries none — put it first in the row. Its words may be a translation reference; it takes no
 * children and has one part to restyle, `root`.
 */

/**
 * @pitfall A key that matches nothing
 *
 * An {@link articleList} compares the key with what each article's page meta names as its
 * category, exactly: `grammar` matches `grammar`, not `Grammar`. The editor's form writes the key
 * in lowercase, so give the articles lowercase categories too. A link whose category no article
 * names shows an empty list — a visitor sees nothing under it.
 */

// Category node: one entry of a Categories list — a link to the page it is on, narrowed to one
// category (`?category=<key>`; an empty key shows everything). The entry of the category being read
// marks itself current, so the list shows where the reader is.
import { defineComponentSide, Link, useHref, useRoute, useSettings, useStyler } from '@mosetta/react';
import { CATEGORY_PARAM, CategoryFilter, ICategorySettings } from './categoryCommon';
import './category.styles.css';

export default defineComponentSide<ICategorySettings>({
  Component() {
    const styler = useStyler();
    const { label, key } = useSettings<ICategorySettings>();
    const route = useRoute();
    // this very page, narrowed (or widened back) — the reader's language and other query kept
    const href = useHref(undefined, { query: CategoryFilter.queryPatch(key) });
    const current = CategoryFilter.isCurrent(route?.search?.[CATEGORY_PARAM], key);
    return (
      <Link {...styler.part('root')}
            className="blog-category"
            href={href}
            aria-current={current ? 'true' : undefined}>
        {label}
      </Link>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { label: 'text' },
  defaultSettings() {
    return { label: 'All articles', key: '' };
  },
});
