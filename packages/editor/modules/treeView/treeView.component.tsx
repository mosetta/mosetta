// Smart widget: the edited page's node OUTLINE — selection, node removal, autosave. The
// live-preview stays pure in `canvas`; this is the structural view.
import { defineComponentModule } from '@distrojs/react';
import { useServerAction } from '@distrojs/react/server-action';
import './treeView.css';
import { Fragment, useEffect, useRef } from 'react';
import { EServerActionStart } from '@distrojs/server-action/client';
import { DEFAULT_SLOT } from '@distrojs/react/hooks';
import { IModuleTreeNodeDoc, IPageDoc } from '@distrojs/content';
import { savePageDraftToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';

const shortName = (reference: string) => /_n_(.+?)_v_/.exec(reference)?.[1] ?? reference;

export default defineComponentModule({
  Component: () => {
    const { session, state } = useEditingSession();
    const save = useServerAction({ token: savePageDraftToken, start: EServerActionStart.START_MANUAL });

    // what the request in flight is carrying: the session may move on before the answer comes back,
    // and only the document that was actually sent can be called saved
    const sent = useRef<IPageDoc | null>(null);
    useEffect(() => {
      if (save.isSuccess() && save.serverData.ok && sent.current) session.markSaved(sent.current);
    }, [save, session]);

    // AUTOSAVE: drafts are drafts — a dirty session persists itself after a 1s lull;
    // the preview iframe refreshes off savedCount. There is no manual save: a button that can
    // only be pressed while the dot is showing adds a decision where none exists.
    useEffect(() => {
      if (!state.dirty || !state.doc || save.isLoading()) return undefined;
      const timer = setTimeout(() => {
        const now = session.snapshot();
        if (!now.dirty || !now.doc) return;
        sent.current = now.doc;
        save.start!({ name: now.pageName!, rev: now.rev!, page: now.doc });
      }, 1000);
      return () => clearTimeout(timer);
    }, [state, save, session]);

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
        {save.isError() && <div className="tree-view__error">{save.serverError.code}</div>}
        {save.isSuccess() && !save.serverData.ok && (
          <div className="tree-view__error"
               data-save-error={save.serverData.code}>{save.serverData.code}</div>
        )}
        <NodeRow node={doc}
                 depth={0} />
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
