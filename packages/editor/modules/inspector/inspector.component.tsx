// Smart widget: the INSPECTOR — hosts the selected node's `.editor.tsx` settings form.
//
// HOSTS, not renders (ADR-0034): the form is a MOUNTED application, put into this panel by a root
// module — the block's own library's when it ships one, the editor's otherwise. A form written in
// another binding is therefore shown by that binding, not by the editor's react.
//
// What the editor owns is the DRAFT, and it crosses the boundary as data: a store under a string
// name in the host's contracts, which this binding's `useSettingsDraft` reads. It used to be a
// react context, which quietly made every settings form react-only.
//
// The store is created ONCE and reads the session when asked, so selecting another node hands the
// same application a new tree instead of building another one.
import { defineComponentModule } from '@distrojs/react';
import { useComponent, useIsPreviewMode, SETTINGS_DRAFT_CONTRACT } from '@distrojs/react/hooks';
import { useServerAction } from '@distrojs/react/server-action';
import './inspector.css';
import { useMemo, useState } from 'react';
import { findNodeDoc, ICatalogEntry } from '@distrojs/content';
import { listComponentsToken } from '../content/contentCommon';
import { useEditingSession } from '../content/useEditingSession';
import { hostedPage } from '../content/mountedTree';
import { useMountedTree } from '../content/useMountedTree';

/** the settings of a node that has none — one object, so a snapshot never changes identity */
const NO_SETTINGS: Record<string, unknown> = {};

const namespaceOf = (reference: string) => /^_ns_(.+?)_t_/.exec(reference)?.[1] ?? '';
const versionOf = (reference: string) => /_v_(.+)$/.exec(reference)?.[1] ?? '';

/**
 * The SPECIMEN inspector (what the bubble shows): the shape it takes with a node selected — the
 * node's id, the ssr toggle, the no-form hint — instead of the live panel's empty state. Static
 * and inert: nothing here reads a session or reaches a catalog.
 */
function InspectorSpecimen() {
  return (
    <div className="inspector">
      <div className="inspector__target">node-7</div>
      <label className="inspector__ssr">
        <input type="checkbox"
               readOnly
               checked={false} />
        Disable server rendering for this branch
      </label>
      <div className="inspector__hint">The module has no settings form</div>
    </div>
  );
}

function InspectorLive() {
  const { session, state } = useEditingSession();
  const self = useComponent().reference;
  // shares the palette's cache entry (same token+input) — no extra request
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const node = state.doc && state.selectedNodeId ? findNodeDoc(state.doc, state.selectedNodeId) : null;
  const components: readonly ICatalogEntry[] = catalog.isSuccess() && catalog.serverData.ok
    ? catalog.serverData.components
    : [];
  const entry = node ? components.find((c) => c.id === node.reference) : undefined;
  const hosted = Boolean(node && state.doc && node.id !== state.doc.id && entry?.hasEditor);

  // THE DRAFT, as data: one store for the panel's lifetime, reading whatever is selected when
  // asked. A snapshot must keep its identity while nothing changed — the session's documents are
  // immutable, so a node's settings object is exactly that.
  const [draftStore] = useState(() => ({
    snapshot: () => {
      const now = session.snapshot();
      const selected = now.doc && now.selectedNodeId ? findNodeDoc(now.doc, now.selectedNodeId) : null;
      return selected?.settings ?? NO_SETTINGS;
    },
    subscribe: session.subscribe,
    update: (patch: Record<string, unknown>) => {
      const selected = session.snapshot().selectedNodeId;
      if (selected) session.updateNodeSettings(selected, patch);
    },
  }));

  // the root that will mount the form: the block's own library ships one → it renders its own
  // blocks and their forms; otherwise ours
  const rootReference = useMemo(() => {
    if (!node) return null;
    const library = components.find((c) => c.isRoot
        && c.reference.namespace === namespaceOf(node.reference)
        && c.reference.version === versionOf(node.reference))?.id;
    return library ?? `_ns_${self.namespace}_t_component_n_page_v_${self.version}`;
  }, [components, node?.reference, self.namespace, self.version]);

  const spec = useMemo(() => (hosted && node && rootReference
    ? {
      rootReference,
      tree: hostedPage(rootReference, [{
        id: `inspector-form-${node.id}`,
        reference: node.reference.replace('_t_component_', '_t_editor_'),
        children: [],
      }]),
      host: { [SETTINGS_DRAFT_CONTRACT]: draftStore },
    }
    : null), [hosted, node?.id, node?.reference, rootReference, draftStore]);
  const { ref, failed } = useMountedTree(spec);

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

  return (
    <div className="inspector"
         data-inspector-form={node.id}>
      <div className="inspector__target">{node.id}</div>
      {ssrToggle}
      {failed && (
        <div className="inspector__hint"
             data-host-failed>Could not render this form</div>
      )}
      {/* the element the form's own application lives in — nothing of ours goes inside it */}
      <div ref={ref} />
    </div>
  );
}

export default defineComponentModule({
  Component: () => (useIsPreviewMode() ? <InspectorSpecimen /> : <InspectorLive />),
  defaultSettings() {
    return {};
  },
});
