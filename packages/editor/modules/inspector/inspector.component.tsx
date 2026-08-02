// Smart widget: the INSPECTOR — hosts the selected node's `.editor.tsx` settings form. The host
// owns the draft contract (ProvideSettingsDraft → useSettingsDraft in the facet);
// the form module itself is loaded THROUGH THE PROTOCOL — a synthetic tree node pointing at the
// paired editor facet, rendered by the same ModuleTreeNodeRenderer (boundary/suspense included).
import { defineComponentModule } from '@distrojs/react';
import { ISettingsDraft } from '@distrojs/react/hooks';
import { ModuleTreeNodeRenderer, ProvideSettingsDraft } from '@distrojs/react/tree';
import { useServerAction } from '@distrojs/react/server-action';
import './inspector.css';
import { findNodeDoc } from '@distrojs/content';
import { listComponentsToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';

export default defineComponentModule({
  Component: () => {
    const { session, state } = useEditingSession();
    // shares the palette's cache entry (same token+input) — no extra request
    const catalog = useServerAction({ token: listComponentsToken, input: {} });

    const node = state.doc && state.selectedNodeId ? findNodeDoc(state.doc, state.selectedNodeId) : null;
    if (!state.doc || !node) {
      return <div className="inspector inspector__hint"
                  data-inspector-empty>Select a node in the Tree</div>;
    }
    // node-level ssr flag (SSR epic stage 4): the ROOT checkbox enables server rendering of the
    // whole page; on any other node the checkbox opts its BRANCH out (ssr:false — cannot be
    // re-enabled deeper, no islands). Unchecked → the field is removed from the doc.
    const flags = node as { ssr?: boolean };
    const isRoot = node.id === state.doc.id;
    const ssrToggle = (
      <label className="inspector__ssr">
        <input type="checkbox"
               data-inspector-ssr={node.id}
               checked={isRoot ? flags.ssr === true : flags.ssr === false}
               onChange={(e) => session.setNodeSsr(
                 node.id,
                 e.target.checked ? (isRoot ? true : false) : undefined,
               )} />
        {isRoot ? 'Render the page on the server (SSR)' : 'Disable server rendering for this branch'}
      </label>
    );
    if (isRoot) {
      return (
        <div className="inspector"
             data-inspector-root>
          {ssrToggle}
          <div className="inspector__hint">Root — page settings; no forms for it yet</div>
        </div>
      );
    }

    const entry = catalog.isSuccess() && catalog.serverData.ok
      ? catalog.serverData.components.find((c) => c.id === node.reference)
      : undefined;
    if (!entry) return <div className="inspector inspector__hint">Loading the catalog…</div>;
    if (!entry.hasEditor) {
      return (
        <div className="inspector"
             data-no-editor={node.reference}>
          {ssrToggle}
          <div className="inspector__hint">The module has no settings form</div>
        </div>
      );
    }

    const editorReference = node.reference.replace('_t_component_', '_t_editor_');
    const draft: ISettingsDraft = {
      draft: node.settings ?? {},
      update: (patch) => session.updateNodeSettings(node.id, patch),
    };

    return (
      <div className="inspector"
           data-inspector-form={node.id}>
        <div className="inspector__target">{node.id}</div>
        {ssrToggle}
        <ProvideSettingsDraft value={draft}>
          <ModuleTreeNodeRenderer moduleTreeNode={{ id: `inspector-form-${node.id}`, reference: editorReference, children: [] }} />
        </ProvideSettingsDraft>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
