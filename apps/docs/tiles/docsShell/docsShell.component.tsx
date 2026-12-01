/**
 * @doc Fumadocs documentation shell
 *
 * Full 3-column documentation layout with a glass sticky topbar, `⌘K` instant search modal,
 * grouped sticky sidebar, comfortable reading column with Prev/Next navigation, and right-hand
 * "On this page" TOC with scroll-spy and one-click Copy Markdown for LLM.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { defineComponentSide, useAddToHead, useChildren, useSettings, useStyler } from '@mosetta/react';
import '@mosetta/ui/base.css';
import './docsShell.styles.css';
import { DOCS_SHELL_DEFAULTS, DocsPageScrollbar, DocsShellCodec } from './docsShellCommon';
import type { IDocsShellSettings, INavGroup, ISearchEntry, ITocItem, TDocsTheme } from './docsShellCommon';
import { DocsPageFooter, DocsSidebar, DocsTopBar } from './docsShellNav';
import { DocsSearchModal, DocsToc } from './docsShellAside';

const THEME_STORAGE_KEY = 'mosetta-docs-theme';

function useThemeSwitch(initial: TDocsTheme): readonly [TDocsTheme, (next: TDocsTheme) => void, boolean] {
  const [theme, setTheme] = useState<TDocsTheme>(initial);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    if (!switching) return undefined;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => setSwitching(false));
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [switching]);

  const change = useCallback((next: TDocsTheme): void => {
    setSwitching(true);
    setTheme(next);
  }, []);

  return [theme, change, switching] as const;
}

export default defineComponentSide<IDocsShellSettings>({
  Component() {
    const styler = useStyler();
    const s = useSettings<IDocsShellSettings>();
    const children = useChildren({ max: 'many' });
    const addToHead = useAddToHead();

    const [theme, changeTheme, switching] = useThemeSwitch('dark');
    const [searchOpen, setSearchOpen] = useState(false);
    const [mobileOpen, setMobileOpen] = useState(false);

    useEffect(() => {
      try {
        const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
        if (stored === 'light' || stored === 'dark') changeTheme(stored);
      } catch {
        // safe: localStorage may be restricted in sandboxed browsers
      }
    }, [changeTheme]);

    useEffect(() => {
      const onKey = (event: KeyboardEvent): void => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault();
          setSearchOpen((prev) => !prev);
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, []);

    const toggleTheme = (): void => {
      const next = theme === 'dark' ? 'light' : 'dark';
      changeTheme(next);
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // safe: persistence is best-effort
      }
    };

    const groups = useMemo(() => DocsShellCodec.parseArray<INavGroup>(s.sidebarJson), [s.sidebarJson]);
    const toc = useMemo(() => DocsShellCodec.parseArray<ITocItem>(s.tocJson), [s.tocJson]);
    const searchEntries = useMemo(() => DocsShellCodec.parseArray<ISearchEntry>(s.searchJson), [s.searchJson]);
    const prev = useMemo(() => DocsShellCodec.parseLink(s.prevJson), [s.prevJson]);
    const next = useMemo(() => DocsShellCodec.parseLink(s.nextJson), [s.nextJson]);
    const isHome = s.layoutMode === 'home';
    const githubUrl = s.githubUrl || DOCS_SHELL_DEFAULTS.githubUrl;

    addToHead('docs-shell:page-scrollbar', 'style', { 'data-docs-scrollbar': '' }, DocsPageScrollbar.css(theme));

    return (
      <div {...styler.part('root')}
           className={`dui-root docs-shell${switching ? ' docs-shell--switching' : ''}`}
           data-docs-theme={theme}>
        <DocsTopBar theme={theme}
                    githubUrl={githubUrl}
                    showMenuButton={!isHome}
                    onOpenSearch={() => setSearchOpen(true)}
                    onToggleTheme={toggleTheme}
                    onToggleMenu={() => setMobileOpen((prev) => !prev)} />

        {isHome ? (
          <main className="docs-shell__home">{children}</main>
        ) : (
          <div className="docs-shell__body">
            <DocsSidebar groups={groups}
                         activePath={s.activePath || '/'}
                         mobileOpen={mobileOpen}
                         onCloseMobile={() => setMobileOpen(false)} />
            <main className="docs-shell__main">
              <article className="docs-shell__article">
                {s.sectionLabel ? <div className="docs-shell__eyebrow">{s.sectionLabel}</div> : null}
                {children}
                <DocsPageFooter prev={prev}
                                next={next} />
              </article>
            </main>
            <DocsToc items={toc}
                     markdownSource={s.markdownSource || ''}
                     githubUrl={githubUrl} />
          </div>
        )}

        <DocsSearchModal open={searchOpen}
                         entries={searchEntries}
                         onClose={() => setSearchOpen(false)} />
      </div>
    );
  },
  defaultSettings() {
    return DOCS_SHELL_DEFAULTS;
  },
});
