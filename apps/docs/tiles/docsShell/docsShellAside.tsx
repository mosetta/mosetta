// Right-hand sticky "On this page" TOC (with Copy Markdown for LLM) and ⌘K search modal.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import { Link } from '@mosetta/react';
import { DocsShellCodec } from './docsShellCommon';
import type { ISearchEntry, ITocItem } from './docsShellCommon';

interface ITocProps {
  readonly items: readonly ITocItem[];
  readonly markdownSource: string;
  readonly githubUrl: string;
}

export function DocsToc({ items, markdownSource, githubUrl }: ITocProps): ReactElement {
  const [activeAnchor, setActiveAnchor] = useState<string>(items[0]?.anchor ?? '');
  const [copiedMd, setCopiedMd] = useState(false);

  useEffect(() => {
    if (!items.length || typeof IntersectionObserver === 'undefined') return undefined;
    const elements = items
      .map((item) => document.getElementById(item.anchor))
      .filter((el): el is HTMLElement => Boolean(el));
    if (!elements.length) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible?.target.id) setActiveAnchor(visible.target.id);
      },
      { rootMargin: '-84px 0px -70% 0px', threshold: 0 },
    );
    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, [items]);

  const copyMarkdown = (): void => {
    if (!markdownSource) return;
    void navigator.clipboard?.writeText(markdownSource).then(
      () => {
        setCopiedMd(true);
        setTimeout(() => setCopiedMd(false), 1800);
      },
      () => {
        // safe: clipboard write may be unavailable
      },
    );
  };

  return (
    <aside className="docs-toc"
           aria-label="On this page">
      <div className="docs-toc__inner">
        {items.length > 0 ? (
          <>
            <div className="docs-toc__heading">On this page</div>
            <ul className="docs-toc__list">
              {items.map((item) => (
                <li key={item.anchor}
                    className={item.level > 2 ? 'docs-toc__nested' : undefined}>
                  <a href={`#${item.anchor}`}
                     className={`docs-toc__link${activeAnchor === item.anchor ? ' docs-toc__link--active' : ''}`}>
                    {item.title}
                  </a>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        <div className="docs-toc__actions">
          {markdownSource ? (
            <button type="button"
                    className="docs-toc__action-btn"
                    onClick={copyMarkdown}>
              {copiedMd ? 'Copied Markdown ✓' : 'Copy page for LLM'}
            </button>
          ) : null}
          <a href={githubUrl}
             target="_blank"
             rel="noreferrer"
             className="docs-toc__ext">
            View on GitHub&nbsp;↗
          </a>
        </div>
      </div>
    </aside>
  );
}

interface ISearchModalProps {
  readonly open: boolean;
  readonly entries: readonly ISearchEntry[];
  readonly onClose: () => void;
}

export function DocsSearchModal({ open, entries, onClose }: ISearchModalProps): ReactElement | null {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const results = useMemo(() => DocsShellCodec.search(entries, query, 12), [entries, query]);

  useEffect(() => {
    if (!open) return;
    setSelected(0);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  if (!open) return null;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelected((prev) => (results.length ? (prev + 1) % results.length : 0));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelected((prev) => (results.length ? (prev - 1 + results.length) % results.length : 0));
    } else if (event.key === 'Enter' && results[selected]) {
      onClose();
      window.location.assign(results[selected].href);
    }
  };

  return (
    <div className="docs-search-backdrop"
         role="dialog"
         aria-modal="true"
         aria-label="Search documentation"
         onClick={onClose}>
      <div className="docs-search-dialog"
           onClick={(event) => event.stopPropagation()}>
        <div className="docs-search-dialog__head">
          <span aria-hidden="true">⌕</span>
          <input ref={inputRef}
                 type="search"
                 className="docs-search-dialog__input"
                 placeholder="Search guides, architecture, packages, hooks…"
                 value={query}
                 onKeyDown={onKeyDown}
                 onChange={(event) => {
                   setQuery(event.target.value);
                   setSelected(0);
                 }} />
          <button type="button"
                  className="docs-search-dialog__esc"
                  onClick={onClose}>
            Esc
          </button>
        </div>

        <ul className="docs-search-dialog__list">
          {results.length === 0 ? (
            <li className="docs-search-dialog__empty">No matching docs found for &ldquo;{query}&rdquo;.</li>
          ) : (
            results.map((item, idx) => (
              <li key={`${item.href}-${item.title}`}>
                <Link href={item.href}
                      className={`docs-search-dialog__item${idx === selected ? ' docs-search-dialog__item--active' : ''}`}
                      onMouseEnter={() => setSelected(idx)}
                      onClick={onClose}>
                  <span className="docs-search-dialog__meta">{item.group}</span>
                  <span className="docs-search-dialog__title">{item.title}</span>
                  {item.snippet ? <span className="docs-search-dialog__snippet">{item.snippet}</span> : null}
                </Link>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
