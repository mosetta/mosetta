/**
 * @ui-case workbench.canvas.unified-select — Settings and Workbench dropdowns use unified Select with keyboard navigation, search, and Escape focus restore
 */
// Auxiliary settings banners, toggles, and specialized views for roots, prefab parts,
// disconnected palettes, auto-binding providers, and tile version upgrades.
import { useState, useSyncExternalStore } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { EditingSession, editingSessionHubOf } from '@mosetta/content';
import type { IBlueprintNodeDoc, ICatalogEntry, IEditingState } from '@mosetta/content';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useDi, useDiOptional } from '@mosetta/react';
import { formatBlueprintRef } from '@mosetta/runtime/naming';
import { TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { upgradeChanges, useUpgrades } from './blockUpgrades';
import type { IOutdatedNode } from './blockUpgrades';
import { noticesOf } from './editingNotices';
import { HostedForm } from './nodeSettingsHosted';
import { PageMetaForm, SettingsSection } from './nodeSettingsMeta';
import { PrefabInstanceForm } from './prefabFields';
import { openInPrefab } from './prefabParts';
import type { IPrefabPart } from './prefabParts';
import { ensureRefsEditing } from './refsEditing';
import type { useMountedTree } from './useMountedTree';
import { WORKSPACE_TOKEN } from '../workbench/workspace';
import { DISTRIBUTIONS_SEGMENT, WorkbenchAddress } from '../workbench/workbenchAddress';

/** Toggles automatic reference binding for a provider block that can create new keys. */
export function AutoBindToggle({ session, node }: { session: EditingSession; node: { id: string; reference: string; autoBind?: boolean } }): ReactElement | null {
  const di = useDi(DI_CONTAINER_TOKEN);
  const refs = ensureRefsEditing(di);
  // the provider's declaration is module code: known once its module is in (the refs say when)
  const keeps = useSyncExternalStore(refs.subscribe, () => refs.canKeep(node.reference)?.type ?? (refs.canKeep(node.reference) ? '' : null));
  if (keeps === null) return null;
  const what = keeps ? `${keeps} fields` : 'fields';
  return (
    <SettingsSection tab="main">
      <label className="settings__ssr"
             title={`Blocks placed in this block's reach get their ${what} linked to it at once — a text is counted, and translated, from its first moment`}>
        <input type="checkbox"
               data-test-id="settings-auto-bind"
               data-settings-auto-bind={node.id}
               checked={node.autoBind === true}
               onChange={(e) => session.setNodeAutoBind(node.id, e.target.checked)} />
        {`Link new blocks' ${what} to this block`}
      </label>
    </SettingsSection>
  );
}

/** Explains why a prefab's inner block is read-only on a page and links to the prefab or owner. */
function PrefabPartNotice({ session, part }: { session: EditingSession; part: IPrefabPart }): ReactElement {
  const di = useDi(DI_CONTAINER_TOKEN);
  const workspace = useDiOptional(WORKSPACE_TOKEN);
  const working = editingSessionHubOf(di)?.active ?? session;
  return (
    <div className="settings__part"
         data-test-id="settings-prefab-part"
         data-prefab={part.prefab.name}>
      <p className="settings__part-text">
        A block of the prefab <b>{part.prefab.name}</b> — seen here, changed in the prefab: a change
        there shows on every page that places it.
      </p>
      <div className="settings__part-actions">
        {workspace ? (
          <button type="button"
                  className="settings__part-action settings__part-action--main"
                  data-test-id="settings-part-open"
                  onClick={() => openInPrefab(workspace, working, part)}>
            Open in prefab
          </button>
        ) : null}
        <button type="button"
                className="settings__part-action"
                data-test-id="settings-part-owner"
                onClick={() => session.selectNode(part.owner.id)}>
          Select the prefab
        </button>
      </div>
    </div>
  );
}

/** Offers a one-step upgrade action when a newer version of the selected block exists in the catalog. */
export function UpgradeLine({ session, node, readOnly }: { session: EditingSession; node: IOutdatedNode; readOnly: boolean }): ReactElement {
  const holder = useDi(TILES_HOLDER_TOKEN);
  const notices = noticesOf(useDi(DI_CONTAINER_TOKEN));
  const { components } = useUpgrades(null);
  const [busy, setBusy] = useState(false);
  const { name, fromVersion, toVersion } = node.upgrade;
  const update = async (): Promise<void> => {
    setBusy(true);
    try {
      session.upgradeNodes(await upgradeChanges(holder, [node], components));
      notices?.show('publish', `Updated ${name} to ${toVersion}`);
    } catch {
      // fallback: upgrade failure is surfaced to the author via the refuse notice
      notices?.show('refuse', `Could not update ${name} to ${toVersion}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings__part settings__part--up"
         data-test-id="settings-upgrade"
         data-from={fromVersion}
         data-to={toVersion}>
      <p className="settings__part-text">
        {`${name} ${fromVersion}\u00A0→ ${toVersion}`}
      </p>
      {readOnly ? null : (
        <div className="settings__part-actions">
          <button type="button"
                  className="settings__part-action settings__part-action--main"
                  data-test-id="settings-upgrade-button"
                  disabled={busy}
                  onClick={() => void update()}>
            {busy ? 'Updating…' : `Update to ${toVersion}`}
          </button>
        </div>
      )}
    </div>
  );
}

/** Explains that a block belongs to a disconnected palette and lets the author delete or reconnect it. */
export function DisconnectedNotice({ session, nodeId, title, readOnly, platformOrigin }: {
  session: EditingSession;
  nodeId: string;
  title: string;
  readOnly: boolean;
  platformOrigin: string | null;
}): ReactElement {
  return (
    <div className="settings__part settings__part--off"
         data-test-id="settings-disconnected"
         data-disconnected={title}>
      <p className="settings__part-text">
        <b>{title}</b> is turned off for this site, so the site does not show this block — not on the
        page, not in its previews. Delete it, or turn {title} on again in Tile palettes.
      </p>
      <div className="settings__part-actions">
        {readOnly ? null : (
          <button type="button"
                  className="settings__part-action settings__part-action--main"
                  data-test-id="settings-disconnected-delete"
                  onClick={() => session.removeNode(nodeId)}>
            Delete the block
          </button>
        )}
        {platformOrigin ? (
          <a className="settings__part-action"
             data-test-id="settings-disconnected-settings"
             href={`${WorkbenchAddress.basePathOf(null, window.location.pathname)}/${DISTRIBUTIONS_SEGMENT}`}>
            Tile palettes
          </a>
        ) : null}
      </div>
    </div>
  );
}

/** Renders the settings panel for a prefab's internal block selected on a page. */
export function PrefabPartSettingsView({ session, state, part, entry, spec, anchorDraft, catalogLoading = false, catalogError = false, hostKnown = true }: {
  session: EditingSession;
  state: IEditingState;
  part: IPrefabPart;
  entry: ICatalogEntry | undefined;
  spec: Parameters<typeof useMountedTree>[0];
  anchorDraft: string | undefined;
  catalogLoading?: boolean;
  catalogError?: boolean;
  hostKnown?: boolean;
}): ReactElement {
  return (
    <div className="settings"
         data-test-id="settings"
         data-settings-part={state.selectedNodeId}
         data-settings-draft={anchorDraft}>
      <PrefabPartNotice session={session}
                        part={part} />
      <fieldset className="settings__fieldset"
                disabled={state.revision !== null}>
        <SettingsSection tab="main">
          <PrefabInstanceForm session={session}
                              node={part.owner}
                              prefab={part.prefab}
                              only={part.node.id} />
        </SettingsSection>
      </fieldset>
      <fieldset className="settings__fieldset"
                disabled
                data-read-only>
        {!entry && catalogLoading ? (
          <div className="settings__hint"
               data-form-loading="">Loading the blocks…</div>
        ) : !entry ? (
          <SettingsSection tab="main">
            <div className="settings__hint"
                 data-host-failed>
              {catalogError
                ? 'Could not load the tile catalog for this block'
                : `Settings are unavailable — block ${part.node.reference} was not found in the tile catalog`}
            </div>
          </SettingsSection>
        ) : entry.hasEditor ? (
          <HostedForm key={`${part.node.id}:${part.node.reference}`}
                      session={session}
                      state={state}
                      node={part.node}
                      spec={spec}
                      header={null}
                      hostKnown={hostKnown}
                      readOnly />
        ) : (
          <SettingsSection tab="main">
            <div className="settings__hint">The block has no settings form</div>
          </SettingsSection>
        )}
      </fieldset>
    </div>
  );
}

/** Renders root component selector, SSR flag, and page metadata for the document root node. */
export function RootSettingsView({ session, state, node, components, self, upgradeLine, ssrToggle, anchorDraft }: {
  session: EditingSession;
  state: IEditingState;
  node: IBlueprintNodeDoc;
  components: readonly ICatalogEntry[];
  self: { readonly namespace: string; readonly version: string };
  upgradeLine: ReactNode;
  ssrToggle: ReactNode;
  anchorDraft: string | undefined;
}): ReactElement {
  const fallback = formatBlueprintRef({ pkg: self.namespace, version: self.version, tile: 'page' });
  const several = (c: ICatalogEntry): boolean => components.some((o) => o.isRoot && o.reference.name === c.reference.name && o.reference.namespace === c.reference.namespace && o.id !== c.id);
  const roots = components.filter((c) => c.isRoot).map((c) => ({ id: c.id, label: several(c) ? `${c.reference.name} ${c.reference.version}` : c.reference.name }));
  if (!roots.some((root) => root.id === fallback)) roots.push({ id: fallback, label: 'page (editor default)' });
  if (!roots.some((root) => root.id === node.reference)) roots.push({ id: node.reference, label: node.reference });
  return (
    <div className="settings"
         data-test-id="settings"
         data-settings-root
         data-settings-draft={anchorDraft}>
      {upgradeLine}
      <SettingsSection tab={state.kind === 'prefabs' ? 'main' : 'other'}>
        <label className="settings__root">
          <span className="settings__root-label">{state.kind === 'prefabs' ? 'Frame' : 'Root component'}</span>
          <Select className="settings__root-select"
                  testId="settings-root-select"
                  ariaLabel={state.kind === 'prefabs' ? 'Frame' : 'Root component'}
                  searchable={roots.length > 5}
                  value={node.reference}
                  options={roots.map((root) => ({ value: root.id, label: root.label }))}
                  onChange={(next) => session.setRootReference(next)} />
          <span className="settings__root-hint">
            {state.kind === 'prefabs'
              ? 'What the prefab previews inside here; on a page, only its blocks are placed'
              : 'The block the whole page renders inside — its shell, styles and scripts'}
          </span>
        </label>
      </SettingsSection>
      {ssrToggle}
      <SettingsSection tab="main">
        <PageMetaForm session={session}
                      meta={state.doc?.meta ?? {}} />
      </SettingsSection>
    </div>
  );
}
