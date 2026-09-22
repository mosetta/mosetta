// Smart widget: the SETTINGS panel (ex-"inspector" — that name now belongs to the canvas
// overlay) — hosts the selected node's `.editor.tsx` settings form.
//
// HOSTS, not renders (ADR-0034): the form is a MOUNTED application, put into this panel by a root
// module — the block's own library's when it ships one, the editor's otherwise. A form written in
// another binding is therefore shown by that binding, not by the editor's react.
//
// What the editor owns is the DRAFT, and it lives where everything the workbench exposes lives:
// in the WORKBENCH's own container, under SETTINGS_DRAFT_TOKEN — the form reads it through the
// parent-container door (PARENT_DI_TOKEN). One store for the workbench's lifetime, reading the
// session when asked, so selecting another node hands the same application a new tree.
import { defineComponentModule } from '@distrojs/react';
import { useComponent } from '@distrojs/react';
import { useDi } from '@distrojs/react';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import { useServerAction } from '@distrojs/react/server-action';
import './settings.css';
import { useMemo } from 'react';
import { EditingSession, findNodeDoc, ICatalogEntry } from '@distrojs/content';
import { listComponentsToken } from '../content/contentCommon';
import { useSelectionEditingSession } from '../content/useEditingSession';
import { ensureSettingsDraft } from '../content/settingsDraft';
import { ensureMediaUpload } from '../content/mediaUpload';
import { hostedPage } from '../content/mountedTree';
import { useMountedTree } from '../content/useMountedTree';

const namespaceOf = (reference: string) => /^_ns_(.+?)_t_/.exec(reference)?.[1] ?? '';
const versionOf = (reference: string) => /_v_(.+)$/.exec(reference)?.[1] ?? '';

// ONE component, live in the bubble too: the specimen renders against a real session that the
// editor facet's previewServices seed — with the canvas node selected, so this panel shows its
// real selected-node shape (id, ssr toggle, no-form hint) without knowing it is being looked at.
/**
 * The page's own words: title, description, cover and date. They ride in the document (versioned
 * with it), feed the head, the article lists and the share card. A field emptied leaves the doc.
 */
function PageMetaForm({ session, meta }: { session: EditingSession; meta: Record<string, string> }) {
  const field = (key: 'title' | 'description' | 'image' | 'date', label: string, placeholder: string, type = 'text') => (
    <label className="settings__meta-field">
      <span className="settings__meta-label">{label}</span>
      <input className="settings__meta-input"
             type={type}
             data-test-id={`settings-meta-${key}`}
             data-field={key}
             value={meta[key] ?? ''}
             placeholder={placeholder}
             onChange={(e) => session.setPageMeta({ [key]: e.target.value })} />
    </label>
  );
  return (
    <div className="settings__meta"
         data-test-id="settings-meta">
      <div className="settings__target">Page</div>
      {field('title', 'Title', 'what the tab and the list show')}
      {field('description', 'Description', 'one or two sentences')}
      {field('image', 'Cover image URL', 'https://…')}
      {field('date', 'Date', '', 'date')}
    </div>
  );
}

function Settings() {
  // anchored to the last SELECTION, not to the active canvas: hovering another canvas switches
  // the active session (focus follows the pointer), and this panel must keep showing the element
  // the user actually picked until they pick another — in whichever canvas that happens
  const { session, state } = useSelectionEditingSession();
  const di = useDi(DI_CONTAINER_TOKEN);
  // what the workbench EXPOSES to hosted forms, in its own container — the form's side of the
  // door is useSettingsDraft (PARENT_DI_TOKEN → SETTINGS_DRAFT_TOKEN)
  ensureSettingsDraft(di, session);
  const self = useComponent().reference;
  // the picture uploader the hosted forms find through the parent chain
  ensureMediaUpload(di, self);
  // shares the palette's cache entry (same token+input) — no extra request
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const node = state.doc && state.selectedNodeId ? findNodeDoc(state.doc, state.selectedNodeId) : null;
  const components: readonly ICatalogEntry[] = catalog.isSuccess() && catalog.serverData.ok
    ? catalog.serverData.components
    : [];
  const entry = node ? components.find((c) => c.id === node.reference) : undefined;
  const hosted = Boolean(node && state.doc && node.id !== state.doc.id && entry?.hasEditor);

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
        id: `settings-form-${node.id}`,
        reference: node.reference.replace('_t_component_', '_t_editor_'),
        children: [],
      }]),
    }
    : null), [hosted, node?.id, node?.reference, rootReference]);
  const { ref, failed } = useMountedTree(spec);

  if (!state.doc || !node) {
    return <div className="settings settings__hint"
                data-test-id="settings"
                data-settings-empty>Select a node in the Tree</div>;
  }
  // which draft the shown selection belongs to — the anchor's identity, visible to tests
  const anchorDraft = state.draftId ?? undefined;
  // node-level ssr flag (SSR epic stage 4): the ROOT checkbox enables server rendering of the
  // whole page; on any other node the checkbox opts its BRANCH out (ssr:false — cannot be
  // re-enabled deeper, no islands). Unchecked → the field is removed from the doc.
  const flags = node as { ssr?: boolean };
  const isRoot = node.id === state.doc.id;
  const ssrToggle = (
    <label className="settings__ssr">
      <input type="checkbox"
             data-test-id="settings-ssr-toggle"
             data-settings-ssr={node.id}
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
      <div className="settings"
           data-test-id="settings"
           data-settings-root
           data-settings-draft={anchorDraft}>
        {ssrToggle}
        <PageMetaForm session={session}
                      meta={(state.doc as { meta?: Record<string, string> }).meta ?? {}} />
      </div>
    );
  }
  if (!entry) return <div className="settings settings__hint">Loading the catalog…</div>;
  if (!entry.hasEditor) {
    return (
      <div className="settings"
           data-no-editor={node.reference}
           data-settings-draft={anchorDraft}>
        {ssrToggle}
        <div className="settings__hint">The module has no settings form</div>
      </div>
    );
  }

  return (
    <div className="settings"
         data-test-id="settings"
         data-settings-form={node.id}
         data-settings-draft={anchorDraft}>
      <div className="settings__target">{node.id}</div>
      {ssrToggle}
      {failed && (
        <div className="settings__hint"
             data-host-failed>Could not render this form</div>
      )}
      {/* the element the form's own application lives in — nothing of ours goes inside it */}
      <div ref={ref} />
    </div>
  );
}

export default defineComponentModule({
  Component: Settings,
  defaultSettings() {
    return {};
  },
});
