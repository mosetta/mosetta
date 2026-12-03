// Top navigation bar, grouped sticky sidebar, and Prev/Next footer for `@mosetta/docs/docsShell`.
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import type { INavGroup, IPageLink } from './docsShellCommon';

const TOP_LINKS = [
  { label: 'Guides', href: '/why-mosetta' },
  { label: 'Architecture', href: '/frontend-architecture' },
  { label: 'Serverless', href: '/server-pipeline' },
  { label: 'Packages', href: '/core' },
] as const;

interface ITopBarProps {
  readonly theme: 'dark' | 'light';
  readonly githubUrl: string;
  readonly showMenuButton: boolean;
  readonly onOpenSearch: () => void;
  readonly onToggleTheme: () => void;
  readonly onToggleMenu: () => void;
}

export function DocsTopBar(props: ITopBarProps): ReactElement {
  return (
    <header className="docs-topbar">
      <div className="docs-topbar__inner">
        <div className="docs-topbar__left">
          {props.showMenuButton ? (
            <button type="button"
                    className="docs-topbar__icon-btn docs-topbar__menu-btn"
                    aria-label="Toggle navigation menu"
                    onClick={props.onToggleMenu}>
              ☰
            </button>
          ) : null}
          <Link href="/"
                className="docs-topbar__brand">
            <span className="docs-topbar__mark"
                  aria-hidden="true">
              <span className="docs-topbar__m1" />
              <span className="docs-topbar__m2" />
              <span className="docs-topbar__m3" />
              <span className="docs-topbar__m4" />
            </span>
            <span>mosetta</span>
            <span className="docs-topbar__pill">docs</span>
          </Link>
          <nav className="docs-topbar__nav"
               aria-label="Primary sections">
            {TOP_LINKS.map((item) => (
              <Link key={item.href}
                    href={item.href}
                    className="docs-topbar__link">
                {item.label}
              </Link>
            ))}
          </nav>
        </div>

        <div className="docs-topbar__right">
          <button type="button"
                  className="docs-topbar__search"
                  onClick={props.onOpenSearch}>
            <span aria-hidden="true">⌕</span>
            <span>Search docs…</span>
            <kbd className="docs-topbar__kbd">⌘K</kbd>
          </button>
          <button type="button"
                  className="docs-topbar__icon-btn"
                  aria-label="Switch color theme"
                  title="Switch dark / light theme"
                  onClick={props.onToggleTheme}>
            {props.theme === 'dark' ? '☀' : '☾'}
          </button>
          <a href={props.githubUrl}
             target="_blank"
             rel="noreferrer"
             className="docs-topbar__icon-btn"
             aria-label="Mosetta on GitHub">
            GH
          </a>
        </div>
      </div>
    </header>
  );
}

interface ISidebarProps {
  readonly groups: readonly INavGroup[];
  readonly activePath: string;
  readonly mobileOpen: boolean;
  readonly onCloseMobile: () => void;
}

export function DocsSidebar({ groups, activePath, mobileOpen, onCloseMobile }: ISidebarProps): ReactElement {
  return (
    <aside className={`docs-sidebar${mobileOpen ? ' docs-sidebar--open' : ''}`}
           aria-label="Documentation navigation">
      <div className="docs-sidebar__scroll">
        {groups.map((group) => (
          <div key={group.label}
               className="docs-sidebar__group">
            <div className="docs-sidebar__heading">{group.label}</div>
            <ul className="docs-sidebar__list">
              {group.items.map((item) => {
                const current = item.href === activePath;
                return (
                  <li key={item.href}>
                    <Link href={item.href}
                          className={`docs-sidebar__item${current ? ' docs-sidebar__item--active' : ''}`}
                          onClick={onCloseMobile}>
                      <span>{item.title}</span>
                      {item.badge ? <span className="docs-sidebar__badge">{item.badge}</span> : null}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </aside>
  );
}

export function DocsPageFooter({ prev, next }: { readonly prev: IPageLink | null; readonly next: IPageLink | null }): ReactElement | null {
  if (!prev && !next) return null;
  return (
    <nav className="docs-pager"
         aria-label="Page pagination">
      {prev ? (
        <Link href={prev.href}
              className="docs-pager__card">
          <span className="docs-pager__dir">← Previous</span>
          <span className="docs-pager__title">{prev.title}</span>
        </Link>
      ) : <div />}
      {next ? (
        <Link href={next.href}
              className="docs-pager__card docs-pager__card--next">
          <span className="docs-pager__dir">Next →</span>
          <span className="docs-pager__title">{next.title}</span>
        </Link>
      ) : <div />}
    </nav>
  );
}
