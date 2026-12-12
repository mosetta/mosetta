/**
 * @ui-surface workbench.tree — Page blueprint tree panel with slot rows and move reorder
 * @ui-case workbench.tree.slots-and-reorder — Tree shows titled slot sections, hides or shows beside canvas, and arms move mode to land block in gap
 */
// Smart widget: the edited page's node OUTLINE — selection, node removal, and the MOVE mode. The
// live-preview stays pure in `canvas`; this is the structural view.
import { defineComponentSide, useDi, useDiOptional, useIsPreviewMode } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import '@mosetta/ui/platform-theme.css';
import '../content/workbenchScale.css';
import './treeView.css';
import { ReactElement, RefObject, useEffect, useMemo, useRef, useState } from 'react';
import type { IEditingState } from '@mosetta/content';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { DOCK_TAB_TOKEN } from '@mosetta/ui';
import { useEditingSession } from '../content/useEditingSession';
import { TooltipHost } from '../content/tooltips';
import { useCtrlHeld } from '../content/useCtrlHeld';
import { noticesOf } from '../content/editingNotices';
import { useProjectPrefabs } from '../content/projectPrefabs';
import { useDisabledDistributions } from '../content/disconnected';
import { useUpgrades } from '../content/blockUpgrades';
import { TreeViewModel } from './treeViewModel';
import { NodeRow } from './treeViewNodeRow';

function useTreeFoldAndFollow(
  state: IEditingState,
  rootRef: RefObject<HTMLDivElement | null>,
  clickedHere: RefObject<string | null>,
): { foldedHere: ReadonlySet<string>; toggleFold: (nodeId: string) => void } {
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const foldedHere = useMemo(
    () => TreeViewModel.foldedIdsForDocument(folded, state.kind, state.pageName),
    [folded, state.kind, state.pageName],
  );
  const toggleFold = (nodeId: string): void => setFolded((prev) => {
    const next = new Set(prev);
    const key = TreeViewModel.foldKeyOf(state.kind, state.pageName, nodeId);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  useEffect(() => {
    const id = state.selectedNodeId;
    const root = rootRef.current;
    const here = clickedHere.current === id;
    clickedHere.current = null;
    if (!id || !root || here) return;
    if (state.doc) {
      const ancestors = TreeViewModel.unfoldTargetsOf(state.doc, id);
      if (ancestors.some((ancestor) => foldedHere.has(ancestor))) {
        setFolded((prev) => {
          const next = new Set(prev);
          for (const ancestor of ancestors) next.delete(TreeViewModel.foldKeyOf(state.kind, state.pageName, ancestor));
          return next;
        });
      }
    }
    const row = [...root.querySelectorAll('[data-node-id], [data-part-id]')]
      .find((el) => (el.getAttribute('data-node-id') ?? el.getAttribute('data-part-id')) === id);
    row?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [state.selectedNodeId]);

  return { foldedHere, toggleFold };
}

const PREVIEW_TREE_ROWS = [
  { id: 'root', label: 'page', depth: 0, selected: false },
  { id: 'hero', label: 'section\u00A0· Hero', depth: 1, selected: true },
  { id: 'heading', label: 'heading', depth: 2, selected: false },
  { id: 'text', label: 'text', depth: 2, selected: false },
] as const;

function TreeViewPreview(): ReactElement {
  return (
    <div className="tree-view"
         data-test-id="tree"
         data-tree-preview>
      <div className="tree-view__header">
        <span>home&nbsp;· r3</span>
      </div>
      {PREVIEW_TREE_ROWS.map((row) => (
        <div key={row.id}
             className={`tree-view__node${row.selected ? ' tree-view__node--selected' : ''}`}
             style={{ paddingLeft: `${8 + row.depth * 14}px` }}>
          <span className="tree-view__label">{row.label}</span>
        </div>
      ))}
    </div>
  );
}

function TreeViewLive(): ReactElement {
  const { session, state } = useEditingSession();
  const notices = noticesOf(useDi(DI_CONTAINER_TOKEN));
  const ctrlHeld = useCtrlHeld();
  const off = useDisabledDistributions();
  const { outdated } = useUpgrades(state.doc, true);
  const upgrades = useMemo(() => new Map(outdated.map((node) => [node.nodeId, node.upgrade])), [outdated]);
  const dockTab = useDiOptional(DOCK_TAB_TOKEN);
  const project = useProjectPrefabs(true);

  useEffect(() => {
    const named = state.kind === 'prefabs' ? `prefab ${state.pageName}` : state.pageName;
    dockTab?.rename(state.pageName ? `Tree\u00A0· ${named}` : 'Tree');
  }, [dockTab, state.kind, state.pageName]);

  const rootRef = useRef<HTMLDivElement>(null);
  const clickedHere = useRef<string | null>(null);
  const { foldedHere, toggleFold } = useTreeFoldAndFollow(state, rootRef, clickedHere);

  if (!state.doc) {
    return (
      <div className="tree-view tree-view__empty"
           data-tree-empty>Open a page draft (Pages panel)</div>
    );
  }

  const doc = state.doc;
  const readOnly = state.revision !== null;
  const movingId = state.movingNodeId;
  const movingFamily = TreeViewModel.movingFamilyOf(doc, movingId);
  const headerDetail = readOnly ? `r${state.revision}` : (doc as { title?: string }).title ?? state.draftId?.slice(0, 8);

  return (
    <TooltipHost>
      <div ref={rootRef}
           onMouseDownCapture={(e) => {
             const row = (e.target as Element).closest?.('[data-node-id], [data-part-id]');
             clickedHere.current = row?.getAttribute('data-node-id') ?? row?.getAttribute('data-part-id') ?? null;
           }}
           className={`tree-view${ctrlHeld ? ' tree-view--ctrl' : ''}${movingId ? ' tree-view--move' : ''}`}
           data-test-id="tree"
           data-tree
           data-tree-moving={movingId ?? undefined}
           data-tree-readonly={readOnly || undefined}>
        <div className="tree-view__header">
          <span data-edited-page={state.pageName}
                data-edited-kind={state.kind}>
            {state.kind === 'prefabs' ? 'prefab ' : ''}{state.pageName}&nbsp;· {headerDetail}
          </span>
          {state.dirty && (
            <span className="tree-view__dirty"
                  data-dirty
                  data-tooltip="Unsaved changes — the draft saves itself after a pause">●</span>
          )}
        </div>
        {state.saveFailure && (
          <div className="tree-view__error"
               data-save-error={state.saveFailure}>{state.saveFailure}</div>
        )}
        <NodeRow node={doc}
                 depth={0}
                 doc={doc}
                 state={state}
                 session={session}
                 notices={notices}
                 movingFamily={movingFamily}
                 readOnly={readOnly}
                 prefabTreeOf={project.treeOf}
                 folded={foldedHere}
                 onFold={toggleFold}
                 off={off}
                 upgrades={upgrades} />
      </div>
    </TooltipHost>
  );
}

function TreeView(): ReactElement {
  if (useIsPreviewMode()) return <TreeViewPreview />;
  return <TreeViewLive />;
}

export default markInternalTile(defineComponentSide({
  Component: TreeView,
  defaultSettings() {
    return {};
  },
}));
