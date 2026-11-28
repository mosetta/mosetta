/**
 * @doc Languages
 *
 * Links to this same page in every language of the project — "English, Español, Deutsch" — the
 * one being read marked current: a header's or footer's language switch. The languages come from
 * the project's settings, not from the block, and each link leads to the page the reader is on,
 * in that language, with the address's query kept. It takes no children; the words of other blocks
 * switch with it when they reference the {@link i18n} block.
 */

/**
 * @topic Naming the languages
 *
 * `names` picks how a language is written: in English ("Spanish, German"), in itself ("Español,
 * Deutsch"), or in the language being read. No name is stored — they come from the runtime's own
 * list of language names (`Intl.DisplayNames`), capitalised, and a language it cannot name shows
 * as its code. `separator` is plain text between two names. The parts to restyle are `root` (the
 * row), `link` (one language) and `separator`.
 */

/**
 * @pitfall One language, one link
 *
 * The block lists whatever languages the project has: in a project with one language it shows a
 * single link to the page itself, marked current. Add the project's languages first, or leave the
 * block out until there are two.
 */

// Languages node: the page in every language of the project — one link each, to this same page in
// that language (`/ru/blog` → `/de/blog`, the query kept). The language being read marks itself
// current. A footer's "English, Spanish, Chinese, …".
import { defineComponentSide, Link, useHrefBuilder, useLanguages, useSettings, useStyler } from '@mosetta/react';
import { ILanguagesSettings, LanguageLabels } from './languagesCommon';
import './languages.styles.css';

export default defineComponentSide<ILanguagesSettings>({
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
              {LanguageLabels.format(code, names ?? 'english', reading)}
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
