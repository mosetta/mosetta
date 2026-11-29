// Highlight spans, action buttons, folder rows, refresh button, and tag-fitting hook for PagesPanel.
import { ReactElement, ReactNode, useEffect, useLayoutEffect, useState } from 'react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/client';
import { refreshLiveSiteToken } from '../content/contentCommon';
import { PagesSearch } from './pagesSearch';
import type { IPathMatch } from './pagesSearch';
import type { IRouteTreeNode } from './routeTree';
import { TAG_GAP } from './pagesPanelModel';
import type { IRouteVm } from './pagesPanelModel';
import { ChevronIcon } from './pagesPanelIcons';

export function Lit({ text, indices }: { readonly text: string; readonly indices: readonly number[] }): ReactElement {
  if (indices.length === 0) return <>{text}</>;
  const lit = new Set(indices);
  const parts: ReactNode[] = [];
  let run = '';
  let runLit = lit.has(0);
  const flush = (key: number): void => {
    if (!run) return;
    parts.push(runLit ? <mark key={key}>{run}</mark> : run);
    run = '';
  };
  for (let i = 0; i < text.length; i += 1) {
    const isLit = lit.has(i);
    if (isLit !== runLit) {
      flush(i);
      runLit = isLit;
    }
    run += text[i];
  }
  flush(text.length);
  return <>{parts}</>;
}

export function HighlightedPath({ path, match }: { readonly path: string; readonly match: IPathMatch | null }): ReactElement {
  return (
    <Lit text={path}
         indices={match?.indices ?? []} />
  );
}

export function useFittingTags(labels: readonly string[]): { ref: (el: HTMLDivElement | null) => void; shown: number } {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [shown, setShown] = useState(labels.length);
  const key = labels.join('\n');
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const Observer = el?.ownerDocument.defaultView?.ResizeObserver;
    if (!el || !Observer) return undefined;
    const observer = new Observer(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  useLayoutEffect(() => {
    if (!el) return;
    const widthOf = (selector: string): number[] => [...el.querySelectorAll<HTMLElement>(selector)].map((t) => t.offsetWidth);
    const [live = 0] = widthOf('[data-tag-kind="live"]');
    const [lock = 0] = widthOf('[data-tag-kind="locked"]');
    const drafts = widthOf('[data-tag-kind="draft"]');
    const [more = 0] = widthOf('[data-tag-kind="more"]');
    setShown(PagesSearch.fittingTags({ room: el.clientWidth - (lock ? lock + TAG_GAP : 0), gap: TAG_GAP, live, drafts, more }));
  }, [el, width, key]);
  return { ref: setEl, shown };
}

export function RouteButton({ testId, action, tooltip, disabled, danger, href, icon, children, onClick }: {
  readonly testId: string;
  readonly action: string;
  readonly tooltip: string;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly href?: string;
  readonly icon: ReactNode;
  readonly children: ReactNode;
  readonly onClick?: () => void;
}): ReactElement {
  const className = `pages-panel__route-button${danger ? ' pages-panel__route-button--danger' : ''}`;
  if (href !== undefined) {
    return (
      <a className={className}
         href={href}
         target="_blank"
         rel="noopener noreferrer"
         data-test-id={testId}
         data-action={action}
         data-tooltip={tooltip}
         onClick={(e) => e.stopPropagation()}>
        {icon}
        <span>{children}</span>
      </a>
    );
  }
  return (
    <button type="button"
            className={className}
            data-test-id={testId}
            data-action={action}
            data-tooltip={tooltip}
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              onClick?.();
            }}>
      {icon}
      <span>{children}</span>
    </button>
  );
}

export function ActionIcon({ testId, action, label, tooltip, disabled, onClick, children }: {
  readonly testId: string;
  readonly action: string;
  readonly label: string;
  readonly tooltip: string;
  readonly disabled?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <button type="button"
            className="pages-panel__icon"
            data-test-id={testId}
            data-action={action}
            data-tooltip={tooltip}
            aria-label={label}
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              onClick();
            }}>
      {children}
    </button>
  );
}

export function RefreshSiteButton(): ReactElement {
  const refresh = useServerAction({ token: refreshLiveSiteToken, start: EServerActionStart.START_MANUAL });
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    if (!refresh.isSuccess() && !refresh.isError()) return undefined;
    const ok = refresh.isSuccess() && refresh.serverData.ok;
    setSaid(!ok ? 'Could not refresh' : refresh.serverData.refreshed ? 'The live site reads anew' : 'Nothing is kept here');
    const timer = setTimeout(() => setSaid(null), 2500);
    return () => clearTimeout(timer);
  }, [refresh]);
  return (
    <>
      {said ? (
        <span className="pages-panel__working"
              data-test-id="pages-panel-refreshed">{said}</span>
      ) : null}
      <button type="button"
              className="pages-panel__create"
              data-test-id="pages-panel-refresh-site"
              disabled={refresh.isLoading()}
              data-tooltip="Refresh the live site: what readers get is read anew from what is stored — after a change made to the store by hand"
              aria-label="Refresh the live site"
              onClick={() => refresh.start!({})}>
        <svg viewBox="0 0 16 16"
             aria-hidden="true">
          <path d="M12.6 6.2A5 5 0 1 0 13 9.4M12.8 2.8v3.6H9.2"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round" />
        </svg>
      </button>
    </>
  );
}

export function FolderRow({ node, depth, folded, onFold }: {
  readonly node: IRouteTreeNode<IRouteVm>;
  readonly depth: number;
  readonly folded: boolean;
  readonly onFold: () => void;
}): ReactElement {
  return (
    <li className="pages-panel__route-item pages-panel__route-item--folder"
        data-test-id="pages-folder"
        data-path={node.path}
        data-depth={depth}>
      <div className="pages-panel__route pages-panel__route--folder"
           role="button"
           tabIndex={0}
           style={{ paddingLeft: `${4 + depth * 18}px` }}
           data-action="fold"
           data-folded={folded || undefined}
           data-tooltip={folded ? 'Show the pages under this path' : 'Hide the pages under this path'}
           onClick={onFold}
           onKeyDown={(e) => {
             if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
               e.preventDefault();
               onFold();
             }
           }}>
        <span className="pages-panel__chevron"
              data-folded={folded || undefined}
              aria-hidden="true">
          {ChevronIcon}
        </span>
        <span className="pages-panel__path">
          <Lit text={node.segment}
               indices={node.lit} />
        </span>
      </div>
    </li>
  );
}
