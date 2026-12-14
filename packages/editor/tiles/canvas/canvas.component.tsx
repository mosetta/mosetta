/**
 * @ui-surface workbench.canvas — Visual page canvas, inspector overlay, settings popover, and action bar
 * @ui-case workbench.canvas.preview-sandbox — Canvas mounts isolated preview iframe via previewToken on real path
 * @ui-case workbench.canvas.inspector-selection — Inspector selects blocks and prefab roots, Ctrl selects branch, click-outside clears, toggle hands page back
 * @ui-case workbench.canvas.block-picker-insert — Block picker inserts blocks, folds providers, fuzzy-searches, previews defaults, and excludes page roots
 * @ui-case workbench.canvas.clipboard-and-delete — Copy, cut, and paste blocks or slot children via JSON envelope and delete selected non-root block
 * @ui-case workbench.canvas.settings-and-autosave — Settings tabs, SSR toggle, and live autosave update preview without iframe rebuild
 * @ui-case workbench.canvas.undo-redo — Undo and Redo step draft history without hijacking focused form inputs
 * @ui-case workbench.canvas.conflict-resolution — Foreign save conflict lets user fork local edits or roll back to stored draft
 * @ui-case workbench.canvas.action-bar-and-preview-links — Action bar restarts preview, toggles fullscreen, publishes to read-only revision, and opens or shares preview links
 * @ui-case workbench.canvas.kits-and-media [browser] — Kits blocks, custom palettes, media upload publish gate, and translation tool work end-to-end
 * @ui-case workbench.canvas.viewport-presets — Viewport switch draws the preview at Desktop, Tablet or Mobile width, remembers the choice, keeps the inspector on the blocks
 */
// Smart widget: the PREVIEW — an iframe onto the page's real path + ?previewToken, and the
// selection/insertion overlay drawn on top of it.
import { defineComponentSide, useComponent, useDi, useDiOptional, useIsPreviewMode } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { ReactElement, RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { PageTreeOps } from '@mosetta/content';
import type { EditingSession, IEditingState, IPageDoc } from '@mosetta/content';
import { previewOpenHref } from '@mosetta/content/preview';
import { useServerAction } from '@mosetta/react/server-action';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { DOCK_TAB_TOKEN } from '@mosetta/ui';
import '@mosetta/ui/platform-theme.css';
import '../content/workbenchScale.css';
import './canvas.css';
import { paletteDraftsToken } from '../content/contentCommon';
import type { IPaletteDrafts } from '../content/contentCommon';
import { useCanvasEditingSession } from '../content/useEditingSession';
import { useCtrlHeld } from '../content/useCtrlHeld';
import { noticesOf } from '../content/editingNotices';
import { ensureEditorViews, ensureSettingsDraft } from '../content/settingsDraft';
import { useFeedProjectConfig } from '../content/projectConfig';
import { ensureRefsEditing } from '../content/refsEditing';
import { watchArrivals } from '../content/autoBind';
import { useFeedPrefabTrees, useProjectPrefabs } from '../content/projectPrefabs';
import { PreviewBridgeProtocol } from '../previewBridge/previewBridgeCommon';
import { useChromeNodes } from './providerChrome';
import type { IRect } from './popoverPlacement';
import type { TAxis } from './ghosts';
import { PREVIEW_FRAME_HOST_TOKEN } from './previewFrameHost';
import type { ICanvasSettings } from './canvasOverlayModel';
import { usePreviewLink } from './canvasPreviewLink';
import { useCanvasPublishAndDrafts, useCanvasRealmSync, useCanvasUpgrades } from './canvasSessionActions';
import { useCanvasOverlayState, useCanvasSettingsPopoverState, useCanvasToolSelection } from './canvasOverlayController';
import { CanvasViewport } from './canvasViewport';
import { useCanvasViewportPreset } from './useCanvasViewportPreset';

const NO_PALETTE_DRAFTS: readonly IPaletteDrafts[] = [];

function useCanvasDockTabTitle(state: IEditingState): string | null {
  const dockTab = useDiOptional(DOCK_TAB_TOKEN);
  useEffect(() => {
    if (!dockTab) return;
    const revSuffix = state.revision != null ? `\u00A0· r${state.revision}` : '';
    const named = state.kind === 'prefabs' ? `prefab ${state.pageName}` : state.pageName;
    dockTab.rename(state.pageName ? `Canvas\u00A0· ${named}${revSuffix}` : 'Canvas');
    dockTab.setMeta({ editingPage: state.pageName, editingDraftId: state.draftId, editingRevision: state.revision });
  }, [dockTab, state.kind, state.pageName, state.draftId, state.revision]);
  return dockTab?.id ?? null;
}

function useCanvasPickHandlers(options: {
  readonly session: EditingSession;
  readonly markInteractive: () => void;
  readonly markHovered: () => void;
}) {
  const { session, markInteractive, markHovered } = options;
  const pickedRef = useRef<string | null>(null);
  const sideRef = useRef<{ rect: IRect | null; axis: TAxis }>({ rect: null, axis: 'column' });
  const [pointerAtEnd, setPointerAtEnd] = useState(true);

  const onPick = useCallback((nodeId: string | null, ctrl: boolean, part: string | null) => {
    markInteractive();
    const doc = session.snapshot().doc;
    if (!doc) return;
    if (session.snapshot().insertionPoint) return session.setInsertionPoint(null);
    if (ctrl) {
      if (nodeId && PageTreeOps.findNode(doc, nodeId)) session.toggleMultiSelect(nodeId);
      return;
    }
    if (!nodeId || nodeId === doc.id) {
      pickedRef.current = null;
      return session.selectNode(null);
    }
    if (!PageTreeOps.findNode(doc, nodeId)) return;
    const picked = part ?? nodeId;
    pickedRef.current = picked;
    session.selectNode(picked);
  }, [session, markInteractive]);

  const onHover = useCallback((nodeId: string | null, part: string | null) => {
    markHovered();
    session.hoverNode(part ?? nodeId);
  }, [session, markHovered]);

  const onPointer = useCallback((x: number, y: number) => {
    const { rect, axis } = sideRef.current;
    if (!rect) return;
    setPointerAtEnd(axis === 'row' ? x >= rect.x + rect.width / 2 : y >= rect.y + rect.height / 2);
  }, []);

  return { pickedRef, sideRef, pointerAtEnd, onPick, onHover, onPointer };
}

function resolvePreviewUrls(options: {
  readonly state: IEditingState;
  readonly bridgeId: string;
  readonly previewHost: unknown;
  readonly rebuilds: number;
  readonly restarts: number;
}) {
  const { state, bridgeId, previewHost, rebuilds, restarts } = options;
  const pattern = (state.doc as { pattern?: string } | null)?.pattern ?? '/';
  const tokenEntity = state.kind === 'prefabs' ? `prefab.${state.pageName}` : (state.pageName ?? '');
  const previewToken = state.revision != null ? `${tokenEntity}.r${state.revision}` : `${tokenEntity}.${state.draftId}`;
  const src = previewHost ? `embedded://${previewToken}` : previewOpenHref(previewToken, pattern, { editorBridge: bridgeId });
  return { pattern, tokenEntity, previewToken, src, frameKey: `${src}#${rebuilds}#${restarts}`, previewHref: previewOpenHref(previewToken, pattern) };
}

function useCanvasLinkEffects(options: {
  readonly session: EditingSession;
  readonly state: IEditingState;
  readonly link: ReturnType<typeof usePreviewLink>;
  readonly inspecting: boolean;
  readonly pickedRef: RefObject<string | null>;
}): void {
  const { session, state, link, inspecting, pickedRef } = options;
  useEffect(() => {
    if (link.connected) link.command({ t: 'armed', armed: inspecting });
  }, [link.connected, inspecting, link.command]);
  useEffect(() => {
    if (link.connected && state.selectedNodeId && pickedRef.current !== state.selectedNodeId) {
      link.command({ t: 'reveal', nodeId: state.selectedNodeId });
    }
  }, [link.connected, state.selectedNodeId, link.command]);
  useEffect(() => {
    session.setDeclaredSlots(link.slots.map((slot) => ({ parentId: slot.ownerId, slot: slot.slot })));
  }, [link.slots, session]);
}

function useCanvasBootstrap(session: EditingSession, preview: boolean) {
  const workbenchDi = useDi(DI_CONTAINER_TOKEN);
  const notices = noticesOf(workbenchDi);
  ensureEditorViews(workbenchDi, session);
  ensureSettingsDraft(workbenchDi, session);
  useFeedProjectConfig();
  useEffect(() => watchArrivals(session, ensureRefsEditing(workbenchDi)), [session, workbenchDi]);
  const project = useProjectPrefabs(!preview);
  useFeedPrefabTrees(workbenchDi, project);
  const drafted = useServerAction({ token: paletteDraftsToken, input: {} });
  const paletteDrafts = drafted.isSuccess() && drafted.serverData.ok ? drafted.serverData.palettes : NO_PALETTE_DRAFTS;
  return { notices, project, paletteDrafts };
}

function CanvasLive(): ReactElement {
  const { session, state, markInteractive, markHovered, markLeft } = useCanvasEditingSession();
  const preview = false;
  const { notices, project, paletteDrafts } = useCanvasBootstrap(session, preview);
  const dockTabId = useCanvasDockTabTitle(state);

  const [restarts, setRestarts] = useState(0);
  const [rebuilds, setRebuilds] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [openChrome, setOpenChrome] = useState<string | null>(null);
  const { pickedRef, sideRef, pointerAtEnd, onPick, onHover, onPointer } = useCanvasPickHandlers({ session, markInteractive, markHovered });

  const previewHost = useDiOptional(PREVIEW_FRAME_HOST_TOKEN);
  const initialDocRef = useRef<IPageDoc | null>(state.doc);
  initialDocRef.current = state.doc;
  const bridgeId = PreviewBridgeProtocol.bridgeIdOf(useComponent().reference);
  const urls = resolvePreviewUrls({ state, bridgeId, previewHost, rebuilds, restarts });
  const viewport = useCanvasViewportPreset();

  const link = usePreviewLink({ frameKey: urls.frameKey, preset: viewport.preset, onPick, onHover, onPointer, previewHost, initialDocRef });
  const ctrlHeld = useCtrlHeld();
  const up = useCanvasUpgrades(session, state.doc, preview);
  const pub = useCanvasPublishAndDrafts(session, state);
  const pageOverrides = state.kind === 'pages' ? state.doc?.previewOverride : undefined;
  const takesDrafts = state.kind === 'pages' && state.draftId !== null;

  useCanvasRealmSync({
    session, state, frameKey: urls.frameKey, connected: link.connected, units: link.units, previewHost,
    catalogKnown: up.upgrades.components.length > 0, versions: up.upgrades.versions,
    pageOverrides, command: link.command, onNeedRebuild: () => setRebuilds((count) => count + 1),
  });

  const inspecting = state.inspecting && !fullscreen;
  useCanvasLinkEffects({ session, state, link, inspecting, pickedRef });

  const docKey = `${state.kind}:${state.pageName}:${state.draftId ?? `r${state.revision}`}`;
  const pop = useCanvasSettingsPopoverState(state.selectedNodeId, state.doc?.id, docKey);
  const { chromes, rootOf } = useChromeNodes(state.doc);
  const openChromeNode = chromes.find((node) => node.id === openChrome) ?? null;
  const toolCtrl = useCanvasToolSelection(preview, dockTabId);
  const overlay = useCanvasOverlayState({
    session, state, link, preview, inspecting, ctrlHeld, pointerAtEnd, sideRef, pop, prefabTreeOf: project.treeOf,
  });

  if (!state.doc) {
    return <div className="canvas-view canvas-view__empty"
                data-canvas-empty>The preview of the opened page will appear here</div>;
  }

  return (
    <CanvasViewport doc={state.doc}
                    state={state}
                    session={session}
                    notices={notices}
                    preview={preview}
                    fullscreen={fullscreen}
                    inspecting={inspecting}
                    ctrlHeld={ctrlHeld}
                    pattern={urls.pattern}
                    tokenEntity={urls.tokenEntity}
                    previewToken={urls.previewToken}
                    bridgeId={bridgeId}
                    src={urls.src}
                    frameKey={urls.frameKey}
                    rebuilds={rebuilds}
                    previewHref={urls.previewHref}
                    previewHost={previewHost}
                    docKey={docKey}
                    preset={viewport.preset}
                    onPreset={viewport.select}
                    link={link}
                    chromes={chromes}
                    openChrome={openChrome}
                    openChromeNode={openChromeNode}
                    chromeRootOf={rootOf}
                    toolCtrl={toolCtrl}
                    pop={pop}
                    up={up}
                    pub={pub}
                    overlay={overlay}
                    takesDrafts={takesDrafts}
                    paletteDrafts={paletteDrafts}
                    pageOverrides={pageOverrides}
                    markInteractive={markInteractive}
                    markHovered={markHovered}
                    markLeft={markLeft}
                    onToggleChrome={(id) => setOpenChrome((open) => (open === id ? null : id))}
                    onRestart={() => setRestarts((count) => count + 1)}
                    onFullscreen={setFullscreen} />
  );
}

function Canvas(): ReactElement {
  if (useIsPreviewMode()) {
    return <div className="canvas-view canvas-view__empty"
                data-canvas-preview-stub>A preview inside a preview does not expand</div>;
  }
  return <CanvasLive />;
}

export default markInternalTile(defineComponentSide<ICanvasSettings>({
  Component: Canvas,
  defaultSettings() {
    return {};
  },
}));
