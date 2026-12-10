// THE SELECTED NODE'S SETTINGS, as any host shows them — the canvas popover beside the block, or a
// settings panel a workbench still docks. Hosts the block's own mounted form (or fallback schema
// form), page root metadata, SSR toggles, upgrade notices, and reference pickers.
import { useMemo } from 'react';
import type { ReactElement } from 'react';
import { EditingSession, PageTreeOps, unitOf } from '@mosetta/content';
import type { ICatalogEntry, IEditingState } from '@mosetta/content';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useComponent, useDi } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { blockSchemas, nodeSettingsIssues } from '@mosetta/settings/check';
import './workbenchScale.css';
import './nodeSettings.css';
import { useHostDescription } from '../workbench/projectInfo';
import { useUpgrades } from './blockUpgrades';
import { listComponentsToken } from './contentCommon';
import { disconnectedOf, useDisconnection } from './disconnected';
import { editorFacetRef, formRootOf } from './formRoot';
import { useLazyComponentSettings } from './lazyComponentSettings';
import { ensureMediaUpload } from './mediaUpload';
import { hostedPage, hostFallbackOf } from './mountedTree';
import { SelectedBlockSettings, SsrToggle } from './nodeSettingsHosted';
import { SettingsSection } from './nodeSettingsMeta';
import {
  AutoBindToggle,
  DisconnectedNotice,
  PrefabPartSettingsView,
  RootSettingsView,
  UpgradeLine,
} from './nodeSettingsNotices';
import { PrefabInstanceForm } from './prefabFields';
import { isPartId, prefabPartOf } from './prefabParts';
import { useFeedProjectConfig } from './projectConfig';
import { useFeedPrefabTrees, useProjectPrefabs } from './projectPrefabs';
import { ensureRefsEditing } from './refsEditing';
import { ensureEditorViews, ensureSettingsDraft } from './settingsDraft';
import { useFeedThemeVariables } from './themeVariables';
import type { useMountedTree } from './useMountedTree';

function useNodeSettingsContext(session: EditingSession, state: IEditingState): {
  readonly components: readonly ICatalogEntry[];
  readonly distributions: readonly { readonly namespace: string; readonly title: string }[];
  readonly project: ReturnType<typeof useProjectPrefabs>;
  readonly hostKnown: boolean;
  readonly self: ReturnType<typeof useComponent>['reference'];
} {
  const di = useDi(DI_CONTAINER_TOKEN);
  ensureSettingsDraft(di, session);
  ensureEditorViews(di, session);
  useFeedProjectConfig();
  useFeedThemeVariables(state);
  const self = useComponent().reference;
  const host = useHostDescription();
  ensureMediaUpload(di, host.info?.capabilities.media ?? null);
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const project = useProjectPrefabs();
  useFeedPrefabTrees(di, project);
  const ok = catalog.isSuccess() && catalog.serverData.ok;
  const components = ok ? catalog.serverData.components : [];
  if (components.length) ensureRefsEditing(di).registerBases(components);
  return {
    components,
    distributions: ok ? catalog.serverData.distributions ?? [] : [],
    project,
    hostKnown: host.known,
    self,
  };
}

function useMountedFormSpec(options: {
  readonly hosted: boolean;
  readonly selectedNodeId: string | null;
  readonly reference: string | undefined;
  readonly components: readonly ICatalogEntry[];
  readonly self: ReturnType<typeof useComponent>['reference'];
}): Parameters<typeof useMountedTree>[0] {
  const { hosted, selectedNodeId, reference, components, self } = options;
  const rootReference = useMemo(
    () => (reference ? formRootOf(components, reference, self) : null),
    [components, reference, self.namespace, self.version],
  );
  const rootBase = useMemo(
    () => (rootReference ? components.find((c) => c.id === rootReference)?.base : undefined),
    [components, rootReference],
  );
  return useMemo(() => (hosted && reference && rootReference && selectedNodeId
    ? {
      rootReference,
      ...(rootBase ? { rootBase } : {}),
      tree: hostedPage(rootReference, [{
        id: `settings-form-${selectedNodeId}`,
        reference: editorFacetRef(reference),
        settings: { placement: 'settings' },
        children: [],
      }], hostFallbackOf(self)),
    }
    : null), [hosted, selectedNodeId, reference, rootReference, rootBase, self.namespace, self.version]);
}

function SelectedNodeSettings({ session, state, node, ctx, spec, entry, schemaOf, issues, outdatedNode, offNamespace, platformOrigin }: {
  session: EditingSession;
  state: IEditingState;
  node: NonNullable<ReturnType<typeof PageTreeOps.findNode>>;
  ctx: ReturnType<typeof useNodeSettingsContext>;
  spec: Parameters<typeof useMountedTree>[0];
  entry: ICatalogEntry | undefined;
  schemaOf: ReturnType<typeof blockSchemas>;
  issues: ReturnType<typeof nodeSettingsIssues>;
  outdatedNode: ReturnType<typeof useUpgrades>['outdated'][number] | undefined;
  offNamespace: string | null;
  platformOrigin: string | null;
}): ReactElement {
  const anchorDraft = state.draftId ?? undefined;
  const upgradeLine = outdatedNode ? (
    <SettingsSection tab="main">
      <UpgradeLine session={session}
                   node={outdatedNode}
                   readOnly={state.revision !== null} />
    </SettingsSection>
  ) : null;
  const isRoot = state.doc?.id === node.id;
  const ssrToggle = (
    <SsrToggle session={session}
               node={node}
               isRoot={isRoot} />
  );
  if (isRoot) {
    return (
      <RootSettingsView session={session}
                        state={state}
                        node={node}
                        components={ctx.components}
                        self={ctx.self}
                        upgradeLine={upgradeLine}
                        ssrToggle={ssrToggle}
                        anchorDraft={anchorDraft} />
    );
  }
  if (offNamespace) {
    return (
      <div className="settings"
           data-test-id="settings"
           data-settings-disconnected={node.id}
           data-settings-draft={anchorDraft}>
        <SettingsSection tab="main">
          <DisconnectedNotice session={session}
                              nodeId={node.id}
                              title={ctx.distributions.find((d) => d.namespace === offNamespace)?.title ?? offNamespace}
                              readOnly={state.revision !== null}
                              platformOrigin={platformOrigin} />
        </SettingsSection>
      </div>
    );
  }
  if (unitOf(node.reference)) {
    return (
      <div className="settings"
           data-test-id="settings"
           data-settings-prefab={node.id}
           data-settings-draft={anchorDraft}>
        <SettingsSection tab="main">
          <PrefabInstanceForm session={session}
                              node={node}
                              prefab={ctx.project.treeOf(node.reference)} />
        </SettingsSection>
      </div>
    );
  }
  return (
    <SelectedBlockSettings session={session}
                           state={state}
                           node={node}
                           entry={entry}
                           spec={spec}
                           issues={issues}
                           schema={schemaOf(node.reference)?.schema}
                           upgradeLine={upgradeLine}
                           ssrToggle={ssrToggle}
                           autoBind={(
                             <AutoBindToggle session={session}
                                             node={node} />
                           )}
                           anchorDraft={anchorDraft} />
  );
}

const isHostedTarget = (hostKnown: boolean, entry: ICatalogEntry | undefined, eligible: boolean): boolean => hostKnown && Boolean(entry?.hasEditor) && eligible;

function resolveSelectedTarget(options: {
  readonly state: IEditingState;
  readonly components: readonly ICatalogEntry[];
  readonly treeOf: ReturnType<typeof useProjectPrefabs>['treeOf'];
  readonly disabled: readonly string[];
  readonly hostKnown: boolean;
}): {
  readonly node: ReturnType<typeof PageTreeOps.findNode>;
  readonly part: ReturnType<typeof prefabPartOf>;
  readonly entry: ICatalogEntry | undefined;
  readonly reference: string | undefined;
  readonly offNamespace: string | null;
  readonly hosted: boolean;
} {
  const { state, components, treeOf, disabled, hostKnown } = options;
  if (!state.doc || !state.selectedNodeId) {
    return { node: null, part: null, entry: undefined, reference: undefined, offNamespace: null, hosted: false };
  }
  const node = PageTreeOps.findNode(state.doc, state.selectedNodeId);
  const part = !node && isPartId(state.selectedNodeId) ? prefabPartOf(state.doc, state.selectedNodeId, treeOf) : null;
  const shown = node ?? part?.node ?? null;
  if (!shown) {
    return { node, part, entry: undefined, reference: undefined, offNamespace: null, hosted: false };
  }
  const entry = components.find((c) => c.id === shown.reference);
  const isNonRoot = node !== null && node.id !== state.doc.id;
  const offNamespace = isNonRoot ? disconnectedOf(node.reference, disabled) : null;
  const hosted = isHostedTarget(hostKnown, entry, !offNamespace && (part !== null || isNonRoot));
  return { node, part, entry, reference: shown.reference, offNamespace, hosted };
}

function NodeSettingsBody({ session, state }: { session: EditingSession; state: IEditingState }): ReactElement {
  const ctx = useNodeSettingsContext(session, state);
  const disconnection = useDisconnection();
  const target = resolveSelectedTarget({
    state,
    components: ctx.components,
    treeOf: ctx.project.treeOf,
    disabled: disconnection.disabled,
    hostKnown: ctx.hostKnown,
  });
  const componentsWithSettings = useLazyComponentSettings(ctx.components, target.reference);
  const schemaOf = useMemo(() => blockSchemas(componentsWithSettings), [componentsWithSettings]);
  const issues = useMemo(() => (target.node ? nodeSettingsIssues(target.node, schemaOf) : []), [target.node, schemaOf]);
  const { outdated } = useUpgrades(state.doc);
  const outdatedNode = target.node ? outdated.find((o) => o.nodeId === target.node?.id) : undefined;
  const spec = useMountedFormSpec({
    hosted: target.hosted,
    selectedNodeId: state.selectedNodeId,
    reference: target.reference,
    components: ctx.components,
    self: ctx.self,
  });
  if (state.doc && target.part) {
    return (
      <PrefabPartSettingsView session={session}
                              state={state}
                              part={target.part}
                              entry={target.entry}
                              spec={spec}
                              anchorDraft={state.draftId ?? undefined} />
    );
  }
  if (!state.doc || !target.node) {
    return (
      <div className="settings settings__hint"
           data-test-id="settings"
           data-settings-empty>Select a node in the Tree</div>
    );
  }
  return (
    <SelectedNodeSettings session={session}
                          state={state}
                          node={target.node}
                          ctx={ctx}
                          spec={spec}
                          entry={target.entry}
                          schemaOf={schemaOf}
                          issues={issues}
                          outdatedNode={outdatedNode}
                          offNamespace={target.offNamespace}
                          platformOrigin={disconnection.platformOrigin} />
  );
}

/**
 * The selected node's settings wrapped in a read-only fieldset when viewing an immutable revision.
 */
export function NodeSettings({ session, state }: { session: EditingSession; state: IEditingState }): ReactElement {
  const readOnly = state.revision !== null;
  return (
    <fieldset className="settings__fieldset"
              disabled={readOnly && !isPartId(state.selectedNodeId)}
              data-read-only={readOnly || undefined}>
      <NodeSettingsBody session={session}
                        state={state} />
    </fieldset>
  );
}

export { ensureSettingsPanels, SettingsPanels } from './nodeSettingsHosted';
