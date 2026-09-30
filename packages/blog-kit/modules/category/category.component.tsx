// Category node: one entry of a Categories list — a link to the page it is on, narrowed to one
// category (`?category=<key>`; an empty key shows everything). The entry of the category being read
// marks itself current, so the list shows where the reader is.
import { defineComponentModule, useRoute, useSettings, useStyler } from '@mosetta/react';
import { pathInLanguage } from '@mosetta/core';
import { CATEGORY_PARAM, ICategorySettings } from './categoryCommon';
import './category.styles.css';

export default defineComponentModule<ICategorySettings>({
  Component() {
    const styler = useStyler();
    const { label, key } = useSettings<ICategorySettings>();
    const route = useRoute();
    const path = route?.path ?? '';
    const base = route?.lang && route.languages ? pathInLanguage(path || '/', route.lang, route.languages) : path;
    const href = key ? `${base}?${CATEGORY_PARAM}=${encodeURIComponent(key)}` : base || '?';
    const current = (route?.search?.[CATEGORY_PARAM] ?? '') === (key ?? '');
    return (
      <a {...styler.part('root')}
         className="blog-category"
         href={href}
         aria-current={current ? 'true' : undefined}>
        {label}
      </a>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['label'],
  defaultSettings() {
    return { label: 'All articles', key: '' };
  },
});
