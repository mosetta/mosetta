// Languages node: the page in every language of the project — one link each, to this same page in
// that language (`/ru/blog` → `/de/blog`, the query kept). The language being read marks itself
// current. A footer's "English, Spanish, Chinese, …".
import { defineComponentModule, Link, useHrefBuilder, useLanguages, useSettings, useStyler } from '@mosetta/react';
import { ILanguagesSettings, languageName } from './languagesCommon';
import './languages.styles.css';

export default defineComponentModule<ILanguagesSettings>({
  Component() {
    const styler = useStyler();
    const { names, separator } = useSettings<ILanguagesSettings>();
    const { current: reading, all } = useLanguages();
    const hrefIn = useHrefBuilder();
    return (
      <nav {...styler.part('root')}
           className="i18n-languages"
           aria-label="Languages">
        {all.map((code, i) => (
          <span key={code}>
            {i > 0 && separator ? <span {...styler.part('separator')}
                                        className="i18n-languages__separator"
                                        aria-hidden="true">{separator}</span> : null}
            <Link {...styler.part('link')}
                  className="i18n-languages__link"
                  href={hrefIn(undefined, { lang: code })}
                  hrefLang={code}
                  lang={code}
                  aria-current={code === reading ? 'true' : undefined}>
              {languageName(code, names ?? 'english', reading)}
            </Link>
          </span>
        ))}
      </nav>
    );
  },
  defaultSettings() {
    return { names: 'english', separator: ', ' };
  },
});
