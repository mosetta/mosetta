// Recursive tree node row for TreeView; top-level so React preserves row identity and scroll.
import { Fragment, ReactElement, ReactNode } from 'react';
import { EditingSession, IBlueprintNodeDoc, IEditingState } from '@mosetta/content';
import { EditingNotices } from '../content/editingNotices';
import { disconnectedOf } from '../content/disconnected';
import type { IUpgrade } from '../content/catalogVersions';
import type { IPrefabTree } from '../content/contentCommon';
import { TreeViewModel } from './treeViewModel';
import { NodeRowBadges, PrefabRows, TreeMoveZone, TreeSlotRow } from './treeViewParts';
import { TelemetryAlertBadge } from '../telemetryWorkspace/activeTelemetryAlerts';

export interface INodeRowProps {
  readonly node: IBlueprintNodeDoc;
  readonly depth: number;
  readonly doc: IBlueprintNodeDoc;
  readonly state: IEditingState;
  readonly session: EditingSession;
  readonly notices: EditingNotices | null;
  readonly movingFamily: ReadonlySet<string>;
  readonly readOnly: boolean;
  readonly prefabTreeOf: (reference: string) => IPrefabTree | null;
  readonly folded: ReadonlySet<string>;
  readonly onFold: (nodeId: string) => void;
  readonly off: readonly string[];
  readonly upgrades: ReadonlyMap<string, IUpgrade>;
}

const FOLD_ICON = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M6 3.5L10.5 8 6 12.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

function FoldToggle({ foldable, isFolded, onToggle }: {
  readonly foldable: boolean;
  readonly isFolded: boolean;
  readonly onToggle: () => void;
}): ReactElement {
  if (!foldable) {
    return (
      <span className="tree-view__fold tree-view__fold--none"
            aria-hidden="true" />
    );
  }
  return (
    <button type="button"
            className="tree-view__fold"
            data-test-id="tree-fold-button"
            data-folded={isFolded || undefined}
            aria-label={isFolded ? 'Unfold this block' : 'Fold this block'}
            data-tooltip={isFolded ? 'Show what is inside this block' : 'Hide what is inside this block'}
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}>
      {FOLD_ICON}
    </button>
  );
}

function rowClassName(flags: {
  readonly selected: boolean;
  readonly multi: boolean;
  readonly hovered: boolean;
  readonly moving: boolean;
  readonly disconnected: boolean;
}): string {
  const classes = ['tree-view__node'];
  if (flags.selected) classes.push('tree-view__node--selected');
  if (flags.multi) classes.push('tree-view__node--multi');
  if (flags.hovered) classes.push('tree-view__node--hovered');
  if (flags.moving) classes.push('tree-view__node--moving');
  if (flags.disconnected) classes.push('tree-view__node--off');
  return classes.join(' ');
}

function NodeRowHeader({ props, foldable, isFolded, disconnected }: {
  readonly props: INodeRowProps;
  readonly foldable: boolean;
  readonly isFolded: boolean;
  readonly disconnected: string | null;
}): ReactElement {
  const { node, depth, doc, state, session, movingFamily, readOnly, onFold, upgrades } = props;
  const movingId = state.movingNodeId;
  const inMulti = state.multiSelectedIds.includes(node.id);
  const isSelected = state.selectedNodeId === node.id;
  const isHovered = state.hoveredNodeId === node.id && !isSelected;
  const isMoving = movingFamily.has(node.id);
  const isRoot = node.id === doc.id;
  const label = TreeViewModel.shortName(node.reference);
  const rowClass = rowClassName({
    selected: isSelected,
    multi: inMulti,
    hovered: isHovered,
    moving: isMoving,
    disconnected: disconnected !== null,
  });
  const rootTooltip = isRoot && state.kind === 'prefabs'
    ? 'The prefab’s frame: it previews the blocks here; on a page, only the blocks are placed'
    : undefined;

  return (
    <div className={rowClass}
         data-test-id="tree-node-row"
         data-node-id={node.id}
         data-disconnected={disconnected ?? undefined}
         data-selected={isSelected || undefined}
         data-multi-selected={inMulti || undefined}
         data-hovered={isHovered || undefined}
         data-moving={isMoving || undefined}
         style={{ paddingLeft: `${8 + depth * 14}px` }}
         onClick={(e) => {
           e.stopPropagation();
           if (movingId) {
             session.cancelMove();
             return;
           }
           if (e.ctrlKey || e.metaKey) session.toggleMultiSelect(node.id);
           else session.selectNode(node.id);
         }}>
      <FoldToggle foldable={foldable}
                  isFolded={isFolded}
                  onToggle={() => onFold(node.id)} />
      <span className="tree-view__label"
            data-tooltip={rootTooltip}>
        {isRoot ? `${label} (root)` : label}
      </span>
      {state.kind === 'pages' ? <TelemetryAlertBadge target={{ nodeId: node.id, page: state.pageName, pattern: state.doc?.pattern }}
                                                     testId="tree-telemetry-alert-badge" /> : null}
      <NodeRowBadges nodeId={node.id}
                     upgrade={upgrades.get(node.id)}
                     disconnected={disconnected}
                     showActions={!isRoot && !movingId && !readOnly}
                     session={session} />
    </div>
  );
}

export function NodeRow(props: INodeRowProps): ReactElement {
  const { node, depth, doc, state, session, notices, movingFamily, prefabTreeOf, folded, off } = props;
  const sections = TreeViewModel.slotSectionsOf(node, state);
  const prefab = prefabTreeOf(node.reference);
  const isRoot = node.id === doc.id;
  const foldable = !isRoot && (sections.size > 0 || prefab !== null);
  const isFolded = foldable && folded.has(node.id);
  const disconnected = isRoot ? null : disconnectedOf(node.reference, off);

  const renderBody = (base: number): ReactNode => [...sections].map(([slot, slotChildren]) => (
    <Fragment key={slot}>
      <TreeSlotRow ownerId={node.id}
                   slotName={slot}
                   kids={slotChildren}
                   base={base}
                   state={state}
                   session={session} />
      {slotChildren.map((child, index) => (
        <Fragment key={child.id}>
          <TreeMoveZone ownerId={node.id}
                        slotName={slot}
                        index={index}
                        zoneDepth={base + 2}
                        kids={slotChildren}
                        movingId={state.movingNodeId}
                        movingFamily={movingFamily}
                        session={session}
                        notices={notices} />
          <NodeRow {...props}
                   node={child}
                   depth={base + 2} />
        </Fragment>
      ))}
      <TreeMoveZone ownerId={node.id}
                    slotName={slot}
                    index={slotChildren.length}
                    zoneDepth={base + 2}
                    kids={slotChildren}
                    movingId={state.movingNodeId}
                    movingFamily={movingFamily}
                    session={session}
                    notices={notices} />
    </Fragment>
  ));

  return (
    <>
      <NodeRowHeader props={props}
                     foldable={foldable}
                     isFolded={isFolded}
                     disconnected={disconnected} />
      {isFolded ? null : prefab ? (
        <>
          <PrefabRows nodes={prefab.doc.children}
                      depth={depth + 1}
                      owner={node.id}
                      state={state}
                      session={session}
                      body={renderBody} />
          {TreeViewModel.hasOutlet(prefab.doc.children) ? null : renderBody(depth)}
        </>
      ) : renderBody(depth)}
    </>
  );
}
