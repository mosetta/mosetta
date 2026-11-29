// Toolbar and grouped/tree list body for PagesPanel.
import type { ReactElement } from 'react';
import { SearchField } from '../content/searchField';
import type { IPathMatch } from './pagesSearch';
import type { IRouteTreeNode } from './routeTree';
import type { IEntityWords, IPanelBusy, IRouteVm } from './pagesPanelModel';
import type { IDocOpener } from './pagesPanelOpener';
import { FolderRow, RefreshSiteButton } from './pagesPanelPrimitives';
import { RouteItem } from './pagesPanelRow';

export function PanelToolbar({ words, term, frozen, onTermChange, onCreate }: {
  readonly words: IEntityWords;
  readonly term: string;
  readonly frozen: boolean;
  readonly onTermChange: (next: string) => void;
  readonly onCreate: () => void;
}): ReactElement {
  return (
    <div className="pages-panel__bar">
      <SearchField>
        <input className="pages-panel__search"
               data-test-id="pages-search-bar"
               type="search"
               placeholder={words.kind === 'prefabs' ? 'Search prefabs by name' : 'Search routes — /path, initials (ags), anything'}
               value={term}
               spellCheck={false}
               onChange={(e) => onTermChange(e.target.value)} />
      </SearchField>
      {frozen ? (
        <span className="pages-panel__working"
              data-test-id="pages-panel-working">Working…</span>
      ) : null}
      {words.kind === 'pages' ? <RefreshSiteButton /> : null}
      <button type="button"
              className="pages-panel__create"
              data-test-id="pages-panel-create"
              disabled={frozen}
              data-tooltip={words.kind === 'prefabs' ? 'Create a prefab: blocks to place on many pages, kept in one place' : 'Create a page at a new path'}
              aria-label={`Create a ${words.noun}`}
              onClick={onCreate}>
        <svg viewBox="0 0 16 16"
             aria-hidden="true">
          <path d="M8 3.2v9.6M3.2 8h9.6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7" />
        </svg>
      </button>
    </div>
  );
}

export function EntityListBody({ words, compact, searching, rankedCount, groups, treeRows, expanded, folded, flashName, busyPanel, opener, registerEl, onToggleExpanded, onExpandName, onToggleFold }: {
  readonly words: IEntityWords;
  readonly compact: boolean;
  readonly searching: boolean;
  readonly rankedCount: number;
  readonly groups: readonly [string, readonly { item: IRouteVm; match: IPathMatch }[]][];
  readonly treeRows: readonly { node: IRouteTreeNode<IRouteVm>; depth: number }[];
  readonly expanded: ReadonlySet<string>;
  readonly folded: ReadonlySet<string>;
  readonly flashName: string | null;
  readonly busyPanel: IPanelBusy;
  readonly opener: IDocOpener;
  readonly registerEl: (name: string, el: HTMLLIElement | null) => void;
  readonly onToggleExpanded: (name: string) => void;
  readonly onExpandName: (name: string) => void;
  readonly onToggleFold: (path: string) => void;
}): ReactElement {
  if (rankedCount === 0) {
    return <div className="pages-panel__empty">{searching ? 'Nothing matches' : `No ${words.title.toLowerCase()} yet`}</div>;
  }
  if (compact) {
    return (
      <div className="pages-panel__groups">
        {groups.map(([key, entries]) => (
          <ul key={key}
              className="pages-panel__group"
              data-group={key}>
            {entries.map(({ item, match }) => (
              <RouteItem key={item.entity.name}
                         words={words}
                         busyPanel={busyPanel}
                         route={item}
                         text={item.pattern}
                         lit={searching ? match.indices : []}
                         tree={false}
                         depth={0}
                         expanded={expanded.has(item.entity.name)}
                         highlighted={flashName === item.entity.name}
                         onToggle={() => onToggleExpanded(item.entity.name)}
                         onExpand={() => onExpandName(item.entity.name)}
                         opener={opener}
                         registerEl={registerEl} />
            ))}
          </ul>
        ))}
      </div>
    );
  }
  return (
    <div className="pages-panel__groups">
      <ul className="pages-panel__group pages-panel__tree"
          data-test-id="pages-tree">
        {treeRows.map(({ node, depth }) => (node.route ? (
          <RouteItem key={node.path}
                     words={words}
                     busyPanel={busyPanel}
                     route={node.route}
                     text={node.segment}
                     lit={node.lit}
                     tree
                     depth={depth}
                     expanded={expanded.has(node.route.entity.name)}
                     highlighted={flashName === node.route.entity.name}
                     onToggle={() => onToggleExpanded(node.route!.entity.name)}
                     onExpand={() => onExpandName(node.route!.entity.name)}
                     opener={opener}
                     registerEl={registerEl} />
        ) : (
          <FolderRow key={node.path}
                     node={node}
                     depth={depth}
                     folded={!searching && folded.has(node.path)}
                     onFold={() => onToggleFold(node.path)} />
        )))}
      </ul>
    </div>
  );
}
