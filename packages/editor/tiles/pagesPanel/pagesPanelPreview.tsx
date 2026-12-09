import type { ReactElement } from 'react';
import type { IEntityWords } from './pagesPanelModel';

interface IPreviewRouteItem {
  readonly label: string;
  readonly rev: string;
  readonly draft?: string;
}

const PREVIEW_PAGES: readonly IPreviewRouteItem[] = [
  { label: '/', rev: 'r3', draft: 'draft' },
  { label: '/pricing', rev: 'r2' },
  { label: '/docs/{...slug}', rev: 'r1' },
];

const PREVIEW_PREFABS: readonly IPreviewRouteItem[] = [
  { label: 'Site Header', rev: 'r2' },
  { label: 'Pricing Card', rev: 'r1', draft: 'draft' },
  { label: 'Footer', rev: 'r1' },
];

/** Static local preview of the pages/prefabs directory panel with zero server action or network calls. */
export function PagesPanelPreview({
  words,
  compact,
}: {
  readonly words: IEntityWords;
  readonly compact: boolean;
}): ReactElement {
  const items = words.kind === 'prefabs' ? PREVIEW_PREFABS : PREVIEW_PAGES;
  return (
    <div className={`pages-panel${compact ? ' pages-panel--compact' : ' pages-panel--tree'}`}
         data-test-id="pages-panel"
         data-kind={words.kind}
         data-layout={compact ? 'compact' : 'tree'}
         data-pages-panel-preview>
      <div className="pages-panel__bar">
        <input className="pages-panel__search"
               type="search"
               readOnly
               aria-label={`Filter ${words.title.toLowerCase()}`}
               placeholder={`Filter ${words.title.toLowerCase()}…`}
               value="" />
      </div>
      <div className="pages-panel__groups">
        <ul className="pages-panel__group">
          {items.map((item) => (
            <li key={item.label}
                className="pages-panel__route-item">
              <div className="pages-panel__route">
                <span className="pages-panel__path">{item.label}</span>
                <span className="pages-panel__tags">
                  <span className="pages-panel__tag pages-panel__tag--live">{item.rev}</span>
                  {item.draft ? <span className="pages-panel__tag">{item.draft}</span> : null}
                </span>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
