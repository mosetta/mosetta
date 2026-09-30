// Link node: a word or a few that lead somewhere. An address of this site leads to the reader's
// language (`/blog` read on a Russian page is `/ru/blog` — the platform places the language), and a
// link to where the reader is marks itself current (`aria-current`) — a menu styles its current
// item through the styler's "current" state.
import { defineComponentModule, useHref, useIsCurrent, useSettings, useStyler } from '@mosetta/react';
import { ILinkSettings } from './linkCommon';
import './link.styles.css';

export default defineComponentModule<ILinkSettings>({
  Component() {
    const styler = useStyler();
    const { text, href, newTab, language, currentWhen } = useSettings<ILinkSettings>();
    const target = useHref(href || '/', language ? { lang: language } : undefined);
    const current = useIsCurrent(href || '/', { under: currentWhen === 'prefix' }) && currentWhen !== 'never';
    return (
      <a {...styler.part('root')}
         className="ui-link"
         href={href ? target : undefined}
         aria-current={current ? 'page' : undefined}
         {...(newTab ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
        {text}
      </a>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: ['text'],
  defaultSettings() {
    return { text: 'Link', href: '/', newTab: false, language: '', currentWhen: 'exact' };
  },
});
