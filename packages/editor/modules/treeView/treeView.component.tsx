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
import { IModuleTreeNodeDoc } from '@distrojs/content';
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
  // EVERY slot with children gets its own titled section — the default one included: the outline
  // shows WHERE a node sits, always. A slot row is not a node; it is a DOOR to its children —
  // a Ctrl-click on it picks (or releases) all of them, the row lights when every one is in.
  const NodeRow = ({ node, depth }: { node: IModuleTreeNodeDoc; depth: number }) => {
    const children = node.children ?? [];
    const inDefaultSlot = (child: IModuleTreeNodeDoc) => !child.slot || child.slot === DEFAULT_SLOT;
    const sections = new Map<string, IModuleTreeNodeDoc[]>();
    for (const child of children) {
      const slotName = inDefaultSlot(child) ? DEFAULT_SLOT : child.slot!;
      sections.set(slotName, [...(sections.get(slotName) ?? []), child]);
    }
    // EMPTY slots show too: the document only knows slots with children, the running page's
    // declarations (fed by the canvas) cover the rest
    for (const declared of state.declaredSlots) {
      if (declared.parentId === node.id && !sections.has(declared.slot)) sections.set(declared.slot, []);
    }
    // a SELECTED slot must not vanish with its children (a cut empties it, the paste puts them
    // back INTO it) — an empty section is synthesized for it
    const selSlot = state.selectedSlot;
    if (selSlot && selSlot.parentId === node.id && !sections.has(selSlot.slot)) {
      sections.set(selSlot.slot, []);
    }
    // the SAME language as the canvas: blue = the ordinary selection, yellow = the Ctrl mode.
    // Pickedness is per element (a flat set): a row is lit iff ITS node is picked
    const inMulti = state.multiSelectedIds.includes(node.id);
    const slotRow = (slotName: string, kids: IModuleTreeNodeDoc[]) => {
      const allPicked = kids.length > 0 && kids.every((kid) => state.multiSelectedIds.includes(kid.id));
      const isSelected = selSlot?.parentId === node.id && selSlot.slot === slotName;
      return (
        <div className={`tree-view__slot${allPicked ? ' tree-view__slot--multi' : ''}${isSelected ? ' tree-view__slot--selected' : ''}`}
             data-test-id="tree-slot-row"
             data-slot={slotName}
             data-slot-of={node.id}
             data-selected={isSelected || undefined}
             data-multi-selected={allPicked || undefined}
             style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}
             onClick={(e) => {
               e.stopPropagation();
               // the slot is a DOOR: Ctrl passes the pick to its children; a plain click makes
               // the slot itself the (blue) selection — copy/cut its children, paste inside
               if (e.ctrlKey || e.metaKey) session.toggleMultiSelectSlot(node.id, slotName);
               else session.selectSlot(node.id, slotName);
             }}>
          #{slotName}
        </div>
      );
    };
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
        {[...sections].map(([slot, slotChildren]) => (
          <Fragment key={slot}>
            {slotRow(slot, slotChildren)}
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
