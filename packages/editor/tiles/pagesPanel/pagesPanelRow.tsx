// Single route row for PagesPanel.
import { ReactElement, useCallback, useState } from 'react';
import type { IPageDraftListItem } from '../content/contentCommon';
import { PagesPanelModel } from './pagesPanelModel';
import type { IEntityWords, IPanelBusy, IRouteVm } from './pagesPanelModel';
import type { IDocOpener } from './pagesPanelOpener';
import { ChevronIcon } from './pagesPanelIcons';
import { ManagedPageControls } from './pagesPanelManaged';
import { Lit } from './pagesPanelPrimitives';
import { RouteExpander } from './pagesPanelRevisions';
import { useRouteRowActions } from './pagesPanelRowActions';
import { FoldedRouteTags, RouteRowModals, RouteTreeActions } from './pagesPanelRowParts';
import { EntityBadge } from '../workbench/entityBadge';

export interface IRouteItemProps {
  readonly words: IEntityWords;
  readonly busyPanel: IPanelBusy;
  readonly route: IRouteVm;
  readonly text: string;
  readonly lit: readonly number[];
  readonly tree: boolean;
  readonly depth: number;
  readonly expanded: boolean;
  readonly highlighted: boolean;
  readonly onToggle: () => void;
  readonly onExpand: () => void;
  readonly opener: IDocOpener;
  readonly registerEl: (name: string, el: HTMLLIElement | null) => void;
}

function rowTooltipOf(options: {
  readonly tree: boolean;
  readonly expanded: boolean;
  readonly pattern: string;
  readonly live: number | null;
  readonly tagDrafts: readonly IPageDraftListItem[];
}): string | undefined {
  const { tree, expanded, pattern, live, tagDrafts } = options;
  if (tree) return expanded ? undefined : `Show every version of ${pattern} — its revisions and drafts`;
  if (live !== null) return `Open ${pattern} in a canvas — its live revision r${live}, read-only`;
  if (tagDrafts.length > 0) return `Open ${pattern} in a canvas — its newest draft ${PagesPanelModel.draftLabel(tagDrafts[0])}, for editing`;
  return `Show the versions of ${pattern}`;
}

function RouteToggleButton({ tree, expanded, noun, pushRight, onToggle }: {
  readonly tree: boolean;
  readonly expanded: boolean;
  readonly noun: string;
  readonly pushRight?: boolean;
  readonly onToggle: () => void;
}): ReactElement {
  const tooltip = expanded
    ? undefined
    : `Show every version of this ${noun} — its revisions and drafts`;
  return (
    <button type="button"
            className={`pages-panel__chevron${!tree ? ' pages-panel__chevron--end' : ''}${pushRight ? ' pages-panel__chevron--push' : ''}`}
            data-action="toggle"
            data-folded={expanded ? undefined : true}
            aria-expanded={expanded}
            aria-label={expanded ? 'Hide versions' : 'Show versions'}
            data-tooltip={tooltip ?? ''}
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}>
      {ChevronIcon}
    </button>
  );
}

function RouteRowLine(options: {
  readonly props: IRouteItemProps;
  readonly live: number | null;
  readonly locked: boolean;
  readonly tagDrafts: readonly IPageDraftListItem[];
  readonly busy: boolean;
  readonly onEdit: () => void;
  readonly onOpenPage: () => void;
  readonly onCloneLive: (rev: number) => void;
  readonly onDelete: () => void;
  readonly onMove: () => void;
}): ReactElement {
  const { props, live, locked, tagDrafts, busy, onEdit, onOpenPage, onCloneLive, onDelete, onMove } = options;
  const { words, route, text, lit, tree, depth, expanded, onToggle, onExpand, opener } = props;
  const rowAction = tree ? onToggle : onOpenPage;

  return (
    <div className="pages-panel__route"
         role="button"
         tabIndex={0}
         style={tree ? { paddingLeft: `${4 + depth * 18}px` } : undefined}
         data-action={tree ? 'toggle-versions' : 'open-page'}
         data-tooltip={rowTooltipOf({ tree, expanded, pattern: route.pattern, live, tagDrafts })}
         onClick={rowAction}
         onKeyDown={(e) => {
           if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
             e.preventDefault();
             rowAction();
           }
         }}>
      {tree ? <RouteToggleButton tree
                                 expanded={expanded}
                                 noun={words.noun}
                                 onToggle={onToggle} /> : null}
      <span className="pages-panel__path">
        <Lit text={text}
             indices={lit} />
      </span>
      {words.kind === 'pages' ? <EntityBadge target={{ kind: 'page', id: route.entity.name, pattern: route.pattern }}
                                             testId="pages-entity-badge" /> : null}
      {!expanded && (
        <FoldedRouteTags entity={route.entity}
                         live={live}
                         locked={locked}
                         tagDrafts={tagDrafts}
                         opener={opener}
                         onExpand={onExpand} />
      )}
      {tree && (
        <RouteTreeActions words={words}
                          pattern={route.pattern}
                          live={live}
                          locked={locked}
                          tagDrafts={tagDrafts}
                          busy={busy}
                          onEdit={onEdit}
                          onCloneLive={onCloneLive}
                          onDelete={onDelete} />
      )}
      {!locked && (
        <button type="button"
                className={tree ? 'pages-panel__route-button' : 'pages-panel__move-btn'}
                data-test-id="pages-route-move"
                aria-label={`Move or rename this ${words.noun}`}
                disabled={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  onMove();
                }}>Move</button>
      )}
      {!tree && <RouteToggleButton tree={false}
                                   expanded={expanded}
                                   noun={words.noun}
                                   pushRight={locked}
                                   onToggle={onToggle} />}
    </div>
  );
}

export function RouteItem(props: IRouteItemProps): ReactElement {
  const { words, busyPanel, route, tree, depth, expanded, highlighted, onExpand, opener, registerEl } = props;
  const { entity, pattern } = route;
  const ctrl = useRouteRowActions({ words, route, busyPanel, opener });
  const { revisions, drafts } = PagesPanelModel.versionsOf(entity);
  const live = entity.meta.live ?? null;
  const locked = entity.meta.locked === true;
  const tagDrafts = [...drafts].reverse();

  const [itemEl, setItemEl] = useState<HTMLLIElement | null>(null);
  const itemRef = useCallback((el: HTMLLIElement | null) => {
    registerEl(entity.name, el);
    setItemEl(el);
  }, [entity.name]);

  const openPage = (): void => {
    if (live !== null) opener.openRevision(entity.name, live);
    else if (tagDrafts.length > 0) opener.openDraft(entity.name, tagDrafts[0].id);
    else onExpand();
  };
  const editPage = (): void => {
    if (tagDrafts.length > 0) opener.openDraft(entity.name, tagDrafts[0].id);
    else if (live !== null) opener.openRevision(entity.name, live);
  };

  return (
    <li className={`pages-panel__route-item${highlighted ? ' pages-panel__route-item--flash' : ''}`}
        ref={itemRef}
        data-test-id="pages-route"
        data-page={entity.name}
        data-pattern={pattern}
        data-managed-palette={entity.managed?.palette}
        data-depth={tree ? depth : undefined}
        data-expanded={expanded || undefined}>
      <RouteRowLine props={props}
                    live={live}
                    locked={locked}
                    tagDrafts={tagDrafts}
                    busy={ctrl.busy}
                    onEdit={editPage}
                    onOpenPage={openPage}
                    onCloneLive={ctrl.cloneRev}
                    onDelete={() => ctrl.setConfirmingDelete(true)}
                    onMove={() => ctrl.setMoving(true)} />
      {expanded && (
        <RouteExpander words={words}
                       entity={entity}
                       pattern={pattern}
                       revisions={revisions}
                       drafts={drafts}
                       live={live}
                       locked={locked}
                       tree={tree}
                       depth={depth}
                       busy={ctrl.busy}
                       deleteArmed={ctrl.deleteArmed}
                       publishError={ctrl.publishError}
                       publishDataError={ctrl.publishDataError}
                       opener={opener}
                       onCloneRev={ctrl.cloneRev}
                       onCloneDraft={ctrl.cloneDraft}
                       onPublishDraft={ctrl.setPublishingDraft}
                       onDiscardClick={ctrl.handleDiscardClick}
                       onDeletePage={() => ctrl.setConfirmingDelete(true)}
                       managedControls={itemEl && entity.managed ? (
                         <ManagedPageControls host={itemEl.ownerDocument}
                                              words={words}
                                              entity={entity}
                                              busyPanel={busyPanel}
                                              opener={opener} />
                       ) : null} />
      )}
      {itemEl && <RouteRowModals host={itemEl.ownerDocument}
                                 words={words}
                                 route={route}
                                 live={live}
                                 ctrl={ctrl} />}
    </li>
  );
}
