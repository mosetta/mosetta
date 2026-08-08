// Smart widget: the edited page's node OUTLINE — selection and node removal. The live-preview
// stays pure in `canvas`; this is the structural view.
//
// It shows whether the draft is on disk, but does not put it there: writing is the workbench's
// business (EditingAutosave, armed by useEditingSession), not this panel's. It used to live here,
// which meant closing this tab silently stopped saving the page.
import { defineComponentModule } from '@distrojs/react';
import './treeView.css';
import { Fragment } from 'react';
import { DEFAULT_SLOT, useIsPreviewMode } from '@distrojs/react/hooks';
import { IModuleTreeNodeDoc } from '@distrojs/content';
import { useEditingSession } from '../content/useEditingSession';

const shortName = (reference: string) => /_n_(.+?)_v_/.exec(reference)?.[1] ?? reference;

/** one static row of the SPECIMEN outline, in the live outline's own classes */
function SpecimenRow({ label, depth, selected }: { label: string; depth: number; selected?: boolean }) {
  return (
    <div className={`tree-view__node${selected ? ' tree-view__node--selected' : ''}`}
         style={{ paddingLeft: `${8 + depth * 14}px` }}>
      <span className="tree-view__label">{label}</span>
    </div>
  );
}

/**
 * The SPECIMEN outline (what the bubble shows): a small invented page — root, a branch, a named
 * slot, a selection — instead of the live panel's empty state, which says nothing about what
 * this panel is for.
 */
function TreeViewSpecimen() {
  return (
    <div className="tree-view">
      <div className="tree-view__header">
        <span>home · r4</span>
      </div>
      <SpecimenRow label="home (root)"
                   depth={0} />
      <SpecimenRow label="stack"
                   depth={1} />
      <SpecimenRow label="heading"
                   depth={2} />
      <SpecimenRow label="text"
                   depth={2}
                   selected />
      <SpecimenRow label="card"
                   depth={1} />
      <div className="tree-view__slot"
           style={{ paddingLeft: `${8 + 2 * 14}px` }}>#footer</div>
      <SpecimenRow label="button"
                   depth={3} />
    </div>
  );
}

function TreeViewLive() {
  const { session, state } = useEditingSession();

  if (!state.doc) {
    return <div className="tree-view tree-view__empty"
                data-tree-empty>Open a page draft (Pages panel)</div>;
  }

  const doc = state.doc;
  // children of the default slot hang directly under their parent; every NAMED slot gets its own
  // titled section, so the outline shows WHERE a node sits, not just that it has a name
  const NodeRow = ({ node, depth }: { node: IModuleTreeNodeDoc; depth: number }) => {
    const children = node.children ?? [];
    const inDefaultSlot = (child: IModuleTreeNodeDoc) => !child.slot || child.slot === DEFAULT_SLOT;
    const named = new Map<string, IModuleTreeNodeDoc[]>();
    for (const child of children) {
      if (inDefaultSlot(child)) continue;
      named.set(child.slot!, [...(named.get(child.slot!) ?? []), child]);
    }
    return (
      <>
        <div className={`tree-view__node${state.selectedNodeId === node.id ? ' tree-view__node--selected' : ''}`}
             data-node-id={node.id}
             data-selected={state.selectedNodeId === node.id || undefined}
             style={{ paddingLeft: `${8 + depth * 14}px` }}
             onClick={(e) => {
               e.stopPropagation(); session.selectNode(node.id);
             }}>
          <span className="tree-view__label">
            {node.id === doc.id ? `${doc.id} (root)` : shortName(node.reference)}
          </span>
          {node.id !== doc.id && (
            <button type="button"
                    className="tree-view__remove"
                    data-action="remove"
                    title="remove node"
                    onClick={(e) => {
                      e.stopPropagation(); session.removeNode(node.id);
                    }}>
              ✕
            </button>
          )}
        </div>
        {children.filter(inDefaultSlot).map((c) => (
          <NodeRow key={c.id}
                   node={c}
                   depth={depth + 1} />
        ))}
        {[...named].map(([slot, slotChildren]) => (
          <Fragment key={slot}>
            <div className="tree-view__slot"
                 data-slot={slot}
                 style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}>#{slot}</div>
            {slotChildren.map((c) => (
              <NodeRow key={c.id}
                       node={c}
                       depth={depth + 2} />
            ))}
          </Fragment>
        ))}
      </>
    );
  };

  return (
    <div className="tree-view"
         data-tree>
      {/* no save button: the draft saves itself after a lull, and a button that is disabled
            whenever there is nothing to save only ever says what the dot already says */}
      <div className="tree-view__header">
        <span data-edited-page={state.pageName}>{state.pageName} · r{state.rev}</span>
        {state.dirty && <span className="tree-view__dirty"
                              data-dirty
                              title="unsaved — the draft persists itself after a pause">●</span>}
      </div>
      {state.saveFailure && (
        <div className="tree-view__error"
             data-save-error={state.saveFailure}>{state.saveFailure}</div>
      )}
      <NodeRow node={doc}
               depth={0} />
    </div>
  );
}

export default defineComponentModule({
  Component: () => (useIsPreviewMode() ? <TreeViewSpecimen /> : <TreeViewLive />),
  defaultSettings() {
    return {};
  },
});
