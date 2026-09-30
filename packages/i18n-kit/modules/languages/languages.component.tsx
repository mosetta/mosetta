// Languages node: the page in every language of the project — one link each, to this same page in
// that language (`/ru/blog` → `/de/blog`, the query kept). The language being read marks itself
// current. A footer's "English, Spanish, Chinese, …".
import { defineComponentModule, useRoute, useSettings, useStyler } from '@mosetta/react';
import { pathInLanguage } from '@mosetta/core';
import { ILanguagesSettings, languageName } from './languagesCommon';
import './languages.styles.css';

const FALLBACK = { languages: ['en'], defaultLanguage: 'en' };

export default defineComponentModule<ILanguagesSettings>({
  Component() {
    const styler = useStyler();
    const { names, separator } = useSettings<ILanguagesSettings>();
    const route = useRoute();
    const languages = route?.languages ?? FALLBACK;
    const reading = route?.lang ?? languages.defaultLanguage;
    const path = route?.path ?? '/';
    const query = new URLSearchParams(route?.search ?? {}).toString();
    return (
      <nav {...styler.part('root')}
           className="i18n-languages"
           aria-label="Languages">
        {languages.languages.map((code, i) => (
          <span key={code}>
            {i > 0 && separator ? <span {...styler.part('separator')}
                                        className="i18n-languages__separator"
                                        aria-hidden="true">{separator}</span> : null}
            <a {...styler.part('link')}
               className="i18n-languages__link"
               href={`${pathInLanguage(path, code, languages)}${query ? `?${query}` : ''}`}
               hrefLang={code}
               lang={code}
               aria-current={code === reading ? 'true' : undefined}>
              {languageName(code, names ?? 'english', reading)}
            </a>
          </span>
        ))}
      </nav>
    );
  },
  defaultSettings() {
    return { names: 'english', separator: ', ' };
  },
});
