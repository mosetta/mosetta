// Smart widget: the edited page's node OUTLINE — selection and node removal. The live-preview
// stays pure in `canvas`; this is the structural view.
//
// It shows whether the draft is on disk, but does not put it there: writing is the workbench's
// business (EditingAutosave, armed by useEditingSession), not this panel's. It used to live here,
// which meant closing this tab silently stopped saving the page.
import { defineComponentModule } from '@distrojs/react';
import './treeView.css';
import { Fragment } from 'react';
import { DEFAULT_SLOT } from '@distrojs/react';
import { IModuleTreeNodeDoc, isMultiSelected } from '@distrojs/content';
import { useEditingSession } from '../content/useEditingSession';
import { useCtrlHeld } from '../content/useCtrlHeld';

const shortName = (reference: string) => /_n_(.+?)_v_/.exec(reference)?.[1] ?? reference;

// ONE component, live in the bubble too: the specimen renders against a real session that the
// editor facet's previewServices seed with a small page (previewEnvironment.ts) — the panel
// itself never knows it is being looked at.
function TreeView() {
  const { session, state } = useEditingSession();
  const ctrlHeld = useCtrlHeld();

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
    // the SAME language as the canvas: blue = the ordinary selection, yellow = the Ctrl mode —
    // and in yellow the row lights up for the whole branch, children included
    const inMulti = isMultiSelected(doc, state.multiSelectedIds, node.id);
    return (
      <>
        <div className={`tree-view__node${state.selectedNodeId === node.id ? ' tree-view__node--selected' : ''}${inMulti ? ' tree-view__node--multi' : ''}`}
             data-test-id="tree-node-row"
             data-node-id={node.id}
             data-selected={state.selectedNodeId === node.id || undefined}
             data-multi-selected={inMulti || undefined}
             style={{ paddingLeft: `${8 + depth * 14}px` }}
             onClick={(e) => {
               e.stopPropagation();
               if (e.ctrlKey || e.metaKey) session.toggleMultiSelect(node.id);
               else session.selectNode(node.id);
             }}>
          <span className="tree-view__label">
            {node.id === doc.id ? `${doc.id} (root)` : shortName(node.reference)}
          </span>
          {node.id !== doc.id && (
            <button type="button"
                    className="tree-view__remove"
                    data-test-id="tree-remove-button"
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
    // the container knows the modifier so a plain :hover can wear the mode's colour — with Ctrl
    // down, pointing at a row promises the yellow pick, exactly like hovering in the canvas
    <div className={`tree-view${ctrlHeld ? ' tree-view--ctrl' : ''}`}
         data-test-id="tree"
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
  Component: TreeView,
  defaultSettings() {
    return {};
  },
});
