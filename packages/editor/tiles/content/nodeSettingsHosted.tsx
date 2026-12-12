// Hosted settings form container with arrival tracking, issue banner, and reference pickers.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { EditingSession } from '@mosetta/content';
import type { IBlueprintNodeDoc, ICatalogEntry, IEditingState } from '@mosetta/content';
import { DI_CONTAINER_TOKEN, SingleDiToken } from '@mosetta/di';
import type { DiContainer } from '@mosetta/di';
import { useDi } from '@mosetta/react';
import type { IRefTreeNode } from '@mosetta/runtime/client';
import type { INodeSettingsIssue } from '@mosetta/settings/check';
import { FORM_HOST_CLASS } from '../canvas/settingsTabs';
import { SettingsSection } from './nodeSettingsMeta';
import { FieldRefs } from './nodeSettingsRefs';
import { SchemaSettingsForm } from './nodeSettingsSchemaForm';
import { OpenFieldsForm } from './prefabFields';
import { ensureRefsEditing } from './refsEditing';
import { removalPatch, SettingsIssues } from './settingsIssues';
import { useMountedTree } from './useMountedTree';
import './hostedTile.css';

/** how long the form's markup must hold still to count as arrived — a part of it loading on its own would change it again */
const FORM_SETTLE_MS = 150;
/** a form that draws nothing — or very late — is shown as it is after this */
const FORM_PATIENCE_MS = 4000;

/**
 * Whether the block's own form has arrived in its element. The host marks the form
 * `data-form-loading` until then so the canvas popover does not jump while loading.
 */
function useFormArrived(host: RefObject<HTMLElement | null>): boolean {
  const [arrived, setArrived] = useState(false);
  useEffect(() => {
    const element = host.current;
    if (!element || arrived) return undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => setArrived(true);
    const look = (): void => {
      if (settle !== undefined) clearTimeout(settle);
      settle = element.childElementCount > 0 ? setTimeout(done, FORM_SETTLE_MS) : undefined;
    };
    const patience = setTimeout(done, FORM_PATIENCE_MS);
    const view = element.ownerDocument.defaultView;
    const watch = view?.MutationObserver ? new view.MutationObserver(look) : null;
    watch?.observe(element, { subtree: true, childList: true, characterData: true });
    look();
    return () => {
      clearTimeout(patience);
      if (settle !== undefined) clearTimeout(settle);
      watch?.disconnect();
    };
  }, [host, arrived]);
  return arrived;
}

/** the block's own form, mounted, with the editor's reference pickers beside its fields */
export function HostedForm({ session, state, node, spec, header, readOnly = false, issues = [], hostKnown = true }: {
  session: EditingSession;
  state: IEditingState;
  node: IRefTreeNode;
  spec: Parameters<typeof useMountedTree>[0];
  header: ReactNode;
  /** shown, not changed (a prefab's block): no reference pickers beside the fields */
  readOnly?: boolean;
  /** what the node's settings hold that its block does not take */
  issues?: readonly INodeSettingsIssue[];
  /** whether the host description has settled (null spec after hostKnown means mount cannot proceed) */
  hostKnown?: boolean;
}): ReactElement {
  const { ref, failed } = useMountedTree(spec);
  const arrived = useFormArrived(ref);
  const area = useRef<HTMLDivElement>(null);
  const unavailable = failed || (spec === null && hostKnown);
  // the gutter for the reference circles is kept only where a field can have one — known from the
  // block's declaration, before the circles are measured in (no shift when they appear)
  const refs = ensureRefsEditing(useDi(DI_CONTAINER_TOKEN));
  const readBindable = (): boolean => !readOnly && refs.bindable(node.reference).length > 0;
  const bindable = useSyncExternalStore(refs.subscribe, readBindable, readBindable);
  return (
    <>
      {header}
      {/* on every tab: an issue of the styles is as much in the way as one of the words */}
      <SettingsIssues issues={issues}
                      container={area}
                      onRemove={readOnly ? undefined : (path) => session.updateNodesSettings([{ nodeId: node.id, patch: removalPatch(node.settings ?? {}, path) }])} />
      {unavailable && (
        <SettingsSection tab="main">
          <div className="settings__hint"
               data-host-failed>Could not render this form</div>
        </SettingsSection>
      )}
      <div className="settings__form"
           ref={area}
           data-bindable={bindable || undefined}
           data-form-loading={arrived || unavailable ? undefined : ''}>
        {/* the element the form's own application lives in — nothing of ours goes inside it; the
            pickers are its siblings, in the gutter to the right. */}
        <div ref={ref}
             className={FORM_HOST_CLASS}
             data-test-id="settings-hosted-form" />
        {readOnly ? null : (
          <FieldRefs container={area}
                     session={session}
                     state={state}
                     node={node} />
        )}
      </div>
    </>
  );
}

/** Node-level SSR toggle: enables page SSR on the root or opts a nested branch out of SSR. */
export function SsrToggle({ session, node, isRoot }: { session: EditingSession; node: IBlueprintNodeDoc; isRoot: boolean }): ReactElement {
  const flags = node as { ssr?: boolean };
  return (
    <SettingsSection tab="other">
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
    </SettingsSection>
  );
}

function MissingCatalogEntryView({ reference, anchorDraft, catalogLoading, catalogError, upgradeLine, ssrToggle, openFields }: {
  readonly reference: string;
  readonly anchorDraft: string | undefined;
  readonly catalogLoading: boolean;
  readonly catalogError: boolean;
  readonly upgradeLine: ReactElement | null;
  readonly ssrToggle: ReactElement;
  readonly openFields: ReactElement | null;
}): ReactElement {
  if (catalogLoading) {
    return (
      <div className="settings settings__hint"
           data-form-loading="">Loading the blocks…</div>
    );
  }
  return (
    <div className="settings"
         data-test-id="settings"
         data-settings-failed={reference}
         data-settings-draft={anchorDraft}>
      {upgradeLine}
      {ssrToggle}
      <SettingsSection tab="main">
        <div className="settings__hint"
             data-host-failed>
          {catalogError
            ? 'Could not load the tile catalog for this block'
            : `Settings are unavailable — block ${reference} was not found in the tile catalog`}
        </div>
      </SettingsSection>
      {openFields}
    </div>
  );
}

/** Renders either a block's custom mounted editor form or its generated JSON Schema fallback form. */
export function SelectedBlockSettings({ session, state, node, entry, spec, issues, schema, upgradeLine, ssrToggle, autoBind, anchorDraft, catalogLoading = false, catalogError = false, hostKnown = true }: {
  session: EditingSession;
  state: IEditingState;
  node: IBlueprintNodeDoc;
  entry: ICatalogEntry | undefined;
  spec: Parameters<typeof useMountedTree>[0];
  issues: readonly INodeSettingsIssue[];
  schema: unknown;
  upgradeLine: ReactElement | null;
  ssrToggle: ReactElement;
  autoBind: ReactElement;
  anchorDraft: string | undefined;
  catalogLoading?: boolean;
  catalogError?: boolean;
  hostKnown?: boolean;
}): ReactElement {
  const noForm = useRef<HTMLDivElement>(null);
  const openFields = state.kind === 'prefabs' && state.doc
    ? (
      <SettingsSection tab="other">
        <OpenFieldsForm session={session}
                        doc={state.doc}
                        node={node} />
      </SettingsSection>
    )
    : null;
  if (!entry) {
    return (
      <MissingCatalogEntryView reference={node.reference}
                               anchorDraft={anchorDraft}
                               catalogLoading={catalogLoading}
                               catalogError={catalogError}
                               upgradeLine={upgradeLine}
                               ssrToggle={ssrToggle}
                               openFields={openFields} />
    );
  }
  if (!entry.hasEditor) {
    return (
      <div className="settings"
           data-no-editor={node.reference}
           data-settings-draft={anchorDraft}>
        {upgradeLine}
        {ssrToggle}
        <SettingsIssues issues={issues}
                        container={noForm}
                        onRemove={state.revision !== null ? undefined : (path) => session.updateNodesSettings([{ nodeId: node.id, patch: removalPatch(node.settings ?? {}, path) }])} />
        <SettingsSection tab="main">
          <SchemaSettingsForm session={session}
                              node={node}
                              schema={schema}
                              readOnly={state.revision !== null} />
        </SettingsSection>
        {openFields}
      </div>
    );
  }
  return (
    <div className="settings"
         data-test-id="settings"
         data-settings-form={node.id}
         data-settings-draft={anchorDraft}>
      <HostedForm key={`${node.id}:${node.reference}`}
                  session={session}
                  state={state}
                  node={node}
                  spec={spec}
                  issues={issues}
                  hostKnown={hostKnown}
                  header={(
                    <>
                      {upgradeLine}
                      {ssrToggle}
                      {autoBind}
                    </>
                  )} />
      {openFields}
    </div>
  );
}

/** Tracks how many docked settings panels the workbench currently has mounted. */
export class SettingsPanels {
  private count = 0;

  private readonly listeners = new Set<() => void>();

  readonly snapshot = (): number => this.count;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** a panel came up; the returned function is its going away */
  mount(): () => void {
    this.count += 1;
    this.notify();
    return () => {
      this.count -= 1;
      this.notify();
    };
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

const SETTINGS_PANELS_TOKEN = new SingleDiToken<SettingsPanels>('@mosetta/editor/settings-panels');

export function ensureSettingsPanels(di: DiContainer): SettingsPanels {
  if (!di.hasByToken(SETTINGS_PANELS_TOKEN)) di.registerValueOfToken(SETTINGS_PANELS_TOKEN, new SettingsPanels());
  return di.getByToken(SETTINGS_PANELS_TOKEN);
}
