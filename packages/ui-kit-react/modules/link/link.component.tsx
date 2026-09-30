// Link node: a word or a few that lead somewhere. An address of this site keeps the reader's
// language (`/blog` read on a Russian page leads to `/ru/blog`), and a link to where the reader
// is marks itself current (`aria-current`) — a menu styles its current item through the styler's
// "current" state.
import { defineComponentModule, useRoute, useSettings, useStyler } from '@mosetta/react';
import { pathInLanguage } from '@mosetta/core';
import { ILinkSettings, isSitePath, pathOf } from './linkCommon';
import './link.styles.css';

export default defineComponentModule<ILinkSettings>({
  Component() {
    const styler = useStyler();
    const { text, href, newTab, keepLanguage, currentWhen } = useSettings<ILinkSettings>();
    const route = useRoute();
    const local = isSitePath(href);
    const target = local && keepLanguage !== false && route?.lang && route.languages ? pathInLanguage(href, route.lang, route.languages) : href;
    const here = route?.path;
    const own = local ? pathOf(href) : null;
    const current = here !== undefined && own !== null && (currentWhen === 'exact'
      ? here === own
      : currentWhen === 'prefix' ? here === own || here.startsWith(own.endsWith('/') ? own : `${own}/`) : false);
    return (
      <a {...styler.part('root')}
         className="ui-link"
         href={target || undefined}
         aria-current={current ? 'page' : undefined}
         {...(newTab ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
        {text}
      </a>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['text'],
  defaultSettings() {
    return { text: 'Link', href: '/', newTab: false, keepLanguage: true, currentWhen: 'exact' };
  },
});
