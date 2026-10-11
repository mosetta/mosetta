// Category node: one entry of a Categories list — a link to the page it is on, narrowed to one
// category (`?category=<key>`; an empty key shows everything). The entry of the category being read
// marks itself current, so the list shows where the reader is.
import { defineComponentModule, Link, useHref, useRoute, useSettings, useStyler } from '@mosetta/react';
import { CATEGORY_PARAM, ICategorySettings } from './categoryCommon';
import './category.styles.css';

export default defineComponentModule<ICategorySettings>({
  Component() {
    const styler = useStyler();
    const { label, key } = useSettings<ICategorySettings>();
    const route = useRoute();
    // this very page, narrowed (or widened back) — the reader's language and other query kept
    const href = useHref(undefined, { query: { [CATEGORY_PARAM]: key || null } });
    const current = (route?.search?.[CATEGORY_PARAM] ?? '') === (key ?? '');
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
