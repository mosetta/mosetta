// Canvas session action hooks: publishing drafts, creating drafts from revisions, running block upgrades,
// and synchronizing live trees/overrides with the preview iframe realm.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useDi, useDiOptional } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import { EServerActionStart } from '@mosetta/server-action/client';
import { editingSessionHubOf } from '@mosetta/content';
import type { TContentKind, EditingSession, IEditingState, IPageDoc } from '@mosetta/content';
import { createPageDraftToken, listPagesToken, loadPageDraftToken, publishPageToken } from '../content/contentCommon';
import { upgradeKey } from '../content/updatesModal';
import { upgradeChanges, upgradeGroups, useUpgrades, withLatestTools } from '../content/blockUpgrades';
import type { IUpgradeGroup } from '../content/blockUpgrades';
import { blocksLabel, noticesOf } from '../content/editingNotices';
import { WORKSPACE_TOKEN } from '../workbench/workspace';
import type { TPreviewCommand } from '../previewBridge/previewBridgeCommon';
import type { IPreviewFrameHost } from './previewFrameHost';
import { CanvasOverlayModel } from './canvasOverlayModel';

export interface ICanvasPublishControls {
  readonly liveOfPage: number | null;
  readonly revisionStatus: 'published' | 'archived' | null;
  readonly pageLocked: boolean;
  readonly publishAsk: boolean;
  readonly setPublishAsk: (open: boolean) => void;
  readonly publishError: string | null;
  readonly setPublishError: (error: string | null) => void;
  readonly publishingBusy: boolean;
  readonly creatingDraftBusy: boolean;
  readonly startNewDraft: () => void;
  readonly confirmPublish: (title: string) => void;
}

export interface ICanvasUpgradesControls {
  readonly upgrades: ReturnType<typeof useUpgrades>;
  readonly groups: readonly IUpgradeGroup[];
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly updating: boolean;
  readonly runUpdates: (selected: ReadonlySet<string>) => Promise<void>;
}

function reopenPublishedSessions(options: {
  readonly hub: ReturnType<typeof editingSessionHubOf>;
  readonly session: EditingSession;
  readonly asked: { readonly name: string; readonly draftId: string; readonly kind: TContentKind };
  readonly live: number;
}): void {
  const { hub, session, asked, live } = options;
  const held = hub
    ? hub.keys().map((key) => hub.peek(key)).filter((s): s is EditingSession => s !== null)
    : [session];
  for (const s of held) {
    const st = s.snapshot();
    if (st.kind === asked.kind && st.pageName === asked.name && st.draftId === asked.draftId && st.doc) {
      s.openRevision(asked.name, live, st.doc, asked.kind, st.target);
    }
  }
}

function publishFailureText(publish: {
  isError(): boolean;
  isSuccess(): boolean;
  readonly serverError?: { readonly code: string };
  readonly serverData?: { readonly ok: boolean; readonly code?: string; readonly issues?: readonly string[] };
}): string {
  if (publish.isError()) return publish.serverError?.code ?? 'unknown';
  if (publish.isSuccess() && publish.serverData && !publish.serverData.ok) {
    return [publish.serverData.code ?? 'unknown', ...(publish.serverData.issues ?? [])].join('\n');
  }
  return 'unknown';
}

export function useCanvasPublishAndDrafts(session: EditingSession, state: IEditingState): ICanvasPublishControls {
  const workbenchDi = useDi(DI_CONTAINER_TOKEN);
  const notices = noticesOf(workbenchDi);
  const hub = editingSessionHubOf(workbenchDi);
  const tabs = useDiOptional(WORKSPACE_TOKEN);
  const publish = useServerAction({ token: publishPageToken, start: EServerActionStart.START_MANUAL });
  const listing = useServerAction({ token: listPagesToken, input: { kind: state.kind } });
  const createDraft = useServerAction({ token: createPageDraftToken, start: EServerActionStart.START_MANUAL });
  const readCreatedDraft = useServerAction({ token: loadPageDraftToken, start: EServerActionStart.START_MANUAL });

  const publishingRef = useRef<{ name: string; draftId: string; kind: TContentKind } | null>(null);
  const creatingRef = useRef<{ name: string; kind: TContentKind; draftId?: string; openPage: typeof session.openPage } | null>(null);
  const [publishAsk, setPublishAsk] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);

  const listedPage = listing.isSuccess() && listing.serverData.ok
    ? listing.serverData.pages.find((page) => page.name === state.pageName) ?? null
    : null;

  useEffect(() => {
    const asked = creatingRef.current;
    if (!createDraft.isSuccess() || !createDraft.serverData.ok || !asked) return;
    const { draftId } = createDraft.serverData;
    if (tabs) {
      tabs.open({ kind: asked.kind, page: asked.name, draftId });
      creatingRef.current = null;
    } else {
      asked.draftId = draftId;
      readCreatedDraft.start!({ name: asked.name, draftId, kind: asked.kind });
    }
  }, [createDraft]);

  useEffect(() => {
    const asked = creatingRef.current;
    if (!readCreatedDraft.isSuccess() || !readCreatedDraft.serverData.ok || !asked) return;
    const { draft, target } = readCreatedDraft.serverData;
    if (draft.name !== asked.name || draft.id !== asked.draftId) return;
    creatingRef.current = null;
    asked.openPage(draft.name, draft.id, draft.doc, asked.kind, target);
  }, [readCreatedDraft]);

  useEffect(() => {
    if (createDraft.isSuccess() && !createDraft.serverData.ok) notices?.show('refuse', 'Could not make a draft of this revision');
  }, [createDraft]);

  useEffect(() => {
    if (readCreatedDraft.isError() || (readCreatedDraft.isSuccess() && !readCreatedDraft.serverData.ok)) {
      creatingRef.current = null;
      notices?.show('refuse', 'The draft was created, but it could not be opened');
    }
  }, [readCreatedDraft]);

  useEffect(() => {
    const asked = publishingRef.current;
    if (!asked || publish.isLoading()) return;
    publishingRef.current = null;
    if (publish.isSuccess() && publish.serverData.ok) {
      reopenPublishedSessions({ hub, session, asked, live: publish.serverData.live });
      notices?.show('publish', `Published as r${publish.serverData.live}`);
      setPublishAsk(false);
    } else {
      setPublishError(publishFailureText(publish));
    }
  }, [publish]);

  return {
    liveOfPage: listedPage?.meta.live ?? null,
    revisionStatus: state.revision === null ? null : listedPage?.meta.versions[String(state.revision)] ?? null,
    pageLocked: listedPage?.meta.locked === true,
    publishAsk, setPublishAsk, publishError, setPublishError,
    publishingBusy: publishingRef.current !== null && publish.isLoading(),
    creatingDraftBusy: createDraft.isLoading(),
    startNewDraft: () => {
      if (!state.target || !state.pageName || state.revision == null) return;
      creatingRef.current = { name: state.pageName, kind: state.kind, openPage: session.openPage.bind(session) };
      createDraft.start!({ name: state.pageName, target: state.target, fromRev: state.revision, kind: state.kind });
    },
    confirmPublish: (title) => {
      if (state.draftId === null || state.pageName === null || state.target === null) return;
      setPublishError(null);
      publishingRef.current = { name: state.pageName, draftId: state.draftId, kind: state.kind };
      publish.start!({ name: state.pageName, target: state.target, draftId: state.draftId, kind: state.kind, title });
    },
  };
}

export function useCanvasUpgrades(session: EditingSession, doc: IPageDoc | null, preview: boolean): ICanvasUpgradesControls {
  const workbenchDi = useDi(DI_CONTAINER_TOKEN);
  const notices = noticesOf(workbenchDi);
  const holder = useDi(TILES_HOLDER_TOKEN);
  const upgrades = useUpgrades(doc, !preview);
  const groups = useMemo(() => upgradeGroups(upgrades.outdated, upgrades.versions), [upgrades.outdated, upgrades.versions]);
  const [open, setOpen] = useState(false);
  const [updating, setUpdating] = useState(false);

  const runUpdates = async (selected: ReadonlySet<string>): Promise<void> => {
    const nodes = upgrades.outdated.filter((node) => selected.has(upgradeKey(node.upgrade.namespace, node.upgrade.name)));
    setUpdating(true);
    try {
      session.upgradeNodes(await upgradeChanges(holder, nodes, upgrades.components));
      notices?.show('publish', blocksLabel('Updated', nodes.length));
      setOpen(false);
    } catch {
      // fallback: upgrade failure leaves the document untouched and notifies the author
      notices?.show('refuse', 'Could not update the blocks — nothing was changed');
    } finally {
      setUpdating(false);
    }
  };

  return { upgrades, groups, open, setOpen, updating, runUpdates };
}

export function useCanvasRealmSync(options: {
  readonly session: EditingSession;
  readonly state: IEditingState;
  readonly frameKey: string;
  readonly connected: boolean;
  readonly units: ReadonlySet<string> | null;
  readonly previewHost: IPreviewFrameHost | null;
  readonly catalogKnown: boolean;
  readonly versions: ReturnType<typeof useUpgrades>['versions'];
  readonly pageOverrides: string | undefined;
  readonly command: (cmd: TPreviewCommand) => void;
  readonly onNeedRebuild: () => void;
}): void {
  const { session, state, frameKey, connected, units, previewHost, catalogKnown, versions, pageOverrides, command, onNeedRebuild } = options;
  const bootedRefs = useRef<Set<string>>(new Set());
  useEffect(() => {
    bootedRefs.current = new Set(CanvasOverlayModel.referencesOf(session.snapshot().doc));
  }, [frameKey, session]);

  const docRefs = useMemo(() => CanvasOverlayModel.referencesOf(state.doc), [state.doc]);
  const refsKey = docRefs.join('|');
  const docUnits = useMemo(() => (state.doc ? CanvasOverlayModel.unitNodeIds(state.doc) : []), [state.doc]);
  const unitsKey = docUnits.join('|');
  const unitsRef = useRef(units);
  unitsRef.current = units;
  const fitsRealm = (): boolean => Boolean(previewHost)
    || (docRefs.every((reference) => bootedRefs.current.has(reference))
      && (unitsRef.current === null || docUnits.every((id) => unitsRef.current!.has(id))));

  const landingPoint = state.insertionPoint;
  useEffect(() => {
    if (!connected) return;
    command({ t: 'landing', at: landingPoint ? { parentId: landingPoint.parentId, slot: landingPoint.slot, index: landingPoint.index } : null });
  }, [connected, landingPoint?.parentId, landingPoint?.slot, landingPoint?.index, command]);

  const realmDoc = useMemo(() => (state.doc && catalogKnown ? withLatestTools(state.doc, versions) : null), [state.doc, catalogKnown, versions]);
  useEffect(() => {
    if (!connected || !realmDoc || !fitsRealm()) return;
    command({ t: 'page', page: realmDoc });
  }, [connected, realmDoc, refsKey, unitsKey, command]);

  useEffect(() => {
    if (connected) command({ t: 'views', views: state.views });
  }, [connected, state.views, command]);

  useEffect(() => {
    if (state.doc && !state.dirty && !fitsRealm()) onNeedRebuild();
  }, [refsKey, unitsKey, state.dirty]);

  const builtLookRef = useRef<{ draftId: string | null; overrides: string } | null>(null);
  useEffect(() => {
    if (!state.doc || state.dirty) return;
    const built = builtLookRef.current;
    builtLookRef.current = { draftId: state.draftId, overrides: pageOverrides ?? '' };
    if (built && built.draftId === state.draftId && built.overrides !== (pageOverrides ?? '')) onNeedRebuild();
  }, [pageOverrides, state.dirty, state.draftId]);
}
