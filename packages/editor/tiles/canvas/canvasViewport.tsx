// Canvas viewport shell: ActionBar wiring, preview iframe, fullscreen close button, inspector overlay, and popovers.
import type { ReactElement } from 'react';
import type { EditingSession, IEditingState, IPageDoc } from '@mosetta/content';
import type { IPaletteDrafts } from '../content/contentCommon';
import type { EditingNotices } from '../content/editingNotices';
import { findCatalogEntry } from '../content/formRoot';
import { TooltipHost } from '../content/tooltips';
import type { IChromeNode } from './chromeNodes';
import { CanvasTools } from './canvasTools';
import type { IPreviewFrameHost } from './previewFrameHost';
import type { TVersionBadge } from './canvasOverlayModel';
import { CanvasClipboardController } from './canvasClipboard';
import type { IPreviewLink } from './canvasPreviewLink';
import { ActionBar } from './canvasToolbar';
import type { ICanvasPublishControls, ICanvasUpgradesControls } from './canvasSessionActions';
import type { ICanvasOverlayState, ICanvasSettingsPopoverControls, ICanvasToolSelection } from './canvasOverlayController';
import { CanvasInspectorOverlay } from './canvasInspectorOverlay';
import { CanvasStagePopovers } from './canvasStagePopovers';

export interface ICanvasViewportProps {
  readonly doc: IPageDoc;
  readonly state: IEditingState;
  readonly session: EditingSession;
  readonly notices: EditingNotices | null;
  readonly preview: boolean;
  readonly fullscreen: boolean;
  readonly inspecting: boolean;
  readonly ctrlHeld: boolean;
  readonly pattern: string;
  readonly tokenEntity: string;
  readonly previewToken: string;
  readonly bridgeId: string;
  readonly src: string;
  readonly frameKey: string;
  readonly rebuilds: number;
  readonly previewHref: string;
  readonly previewHost: IPreviewFrameHost | null;
  readonly docKey: string;
  readonly link: IPreviewLink;
  readonly chromes: readonly IChromeNode[];
  readonly openChrome: string | null;
  readonly openChromeNode: IChromeNode | null;
  readonly chromeRootOf: (node: IChromeNode) => string;
  readonly toolCtrl: ICanvasToolSelection;
  readonly pop: ICanvasSettingsPopoverControls;
  readonly up: ICanvasUpgradesControls;
  readonly pub: ICanvasPublishControls;
  readonly overlay: ICanvasOverlayState;
  readonly takesDrafts: boolean;
  readonly paletteDrafts: readonly IPaletteDrafts[];
  readonly pageOverrides: string | undefined;
  readonly markInteractive: () => void;
  readonly markHovered: () => void;
  readonly markLeft: () => void;
  readonly onToggleChrome: (id: string) => void;
  readonly onRestart: () => void;
  readonly onFullscreen: (on: boolean) => void;
}

function versionBadgeOf(state: IEditingState, status: ICanvasPublishControls['revisionStatus']): TVersionBadge | null {
  if (state.revision != null) return { kind: 'revision', rev: state.revision, status };
  if (state.draftId !== null) {
    const name = state.doc?.title ?? state.draftId.slice(0, 8);
    return { kind: 'draft', name, saving: state.dirty };
  }
  return null;
}

function FullscreenCloseButton({ onExit }: { readonly onExit: () => void }): ReactElement {
  return (
    <button type="button"
            className="canvas-view__close"
            data-test-id="canvas-exit-fullscreen-button"
            data-action="exit-fullscreen"
            data-tooltip="Leave full screen"
            aria-label="Leave full screen"
            onClick={onExit}>
      <svg viewBox="0 0 16 16"
           aria-hidden="true">
        <path d="M4.5 4.5l7 7M11.5 4.5l-7 7"
              stroke="currentColor"
              strokeWidth="1.8" />
      </svg>
    </button>
  );
}

function buildPublishAndDraftControls(props: ICanvasViewportProps, editable: boolean) {
  const { state, up, pub } = props;
  const updates = editable && up.upgrades.outdated.length
    ? { count: up.upgrades.outdated.length, onOpen: () => up.setOpen(true) }
    : null;
  const newDraft = !editable && state.pageName !== null && state.target !== null && !pub.pageLocked
    ? { busy: pub.creatingDraftBusy, onNewDraft: pub.startNewDraft }
    : null;
  const publish = state.draftId !== null && state.pageName !== null
    ? {
      busy: pub.publishingBusy,
      dirty: state.dirty,
      onPublish: () => {
        pub.setPublishError(null);
        pub.setPublishAsk(true);
      },
    }
    : null;
  return { updates, newDraft, publish };
}

function buildBarControls(props: ICanvasViewportProps) {
  const { doc, state, session, pop, docKey } = props;
  const openPageSettings = state.kind !== 'prefabs'
    ? () => {
      if (pop.pageSettingsOpen) return pop.setPageSettingsFor(null);
      session.selectNode(doc.id);
      pop.setPageSettingsFor(docKey);
    }
    : null;
  const editable = state.revision == null;
  const canCopy = session.copySelection().length > 0;
  return {
    openPageSettings,
    ...buildPublishAndDraftControls(props, editable),
    canCut: editable && canCopy,
    canCopy,
    canPaste: editable && typeof navigator !== 'undefined' && Boolean(navigator.clipboard?.readText),
    canUndo: editable && (doc.history?.length ?? 0) > 0,
    canRedo: editable && (doc.redo?.length ?? 0) > 0,
  };
}

function CanvasActionBar({ props }: { readonly props: ICanvasViewportProps }): ReactElement {
  const { state, session, notices, chromes, openChrome, toolCtrl, pop, up, previewToken, pattern, previewHref, onToggleChrome, onRestart, onFullscreen } = props;
  const ctrl = buildBarControls(props);

  return (
    <ActionBar inspecting={state.inspecting}
               chromes={chromes}
               openChrome={openChrome}
               onChrome={onToggleChrome}
               tools={toolCtrl.tools.map((node) => ({
                 id: node.id,
                 label: CanvasTools.labelOf(node),
                 iconUrl: findCatalogEntry(up.upgrades.components, node.reference)?.iconUrl,
               }))}
               openTool={toolCtrl.openToolNode?.id ?? null}
               onTool={toolCtrl.toggleTool}
               pageSettingsOpen={pop.pageSettingsOpen}
               onPageSettings={ctrl.openPageSettings}
               version={versionBadgeOf(state, props.pub.revisionStatus)}
               updates={ctrl.updates}
               newDraft={ctrl.newDraft}
               canCut={ctrl.canCut}
               canCopy={ctrl.canCopy}
               canPaste={ctrl.canPaste}
               canUndo={ctrl.canUndo}
               canRedo={ctrl.canRedo}
               previewHref={previewHref}
               publish={ctrl.publish}
               onShare={() => CanvasClipboardController.sharePreview({ previewToken, pattern, previewHref, notices })}
               onRestart={onRestart}
               onFullscreen={() => onFullscreen(true)}
               onInspecting={(on) => session.setInspecting(on)}
               onCut={() => CanvasClipboardController.cutSelection(session, notices)}
               onCopy={() => CanvasClipboardController.copySelection(session, notices)}
               onPaste={() => CanvasClipboardController.pasteSelection(session, notices)}
               onUndo={() => {
                 session.undo();
                 notices?.show('undo', 'Undone');
               }}
               onRedo={() => {
                 session.redo();
                 notices?.show('redo', 'Redone');
               }} />
  );
}

function CanvasStageBody({ props }: { readonly props: ICanvasViewportProps }): ReactElement {
  const { doc, state, session, preview, fullscreen, inspecting, ctrlHeld, pattern, tokenEntity, bridgeId, src, frameKey, rebuilds, previewHref, previewHost, link, openChromeNode, chromeRootOf, toolCtrl, pop, up, pub, overlay, takesDrafts, paletteDrafts, pageOverrides, onFullscreen } = props;
  return (
    <div className="canvas-view__stage"
         ref={link.stageRef}>
      {fullscreen && <FullscreenCloseButton onExit={() => onFullscreen(false)} />}
      <iframe key={frameKey}
              ref={link.frameRef}
              className="canvas-view__frame"
              title={state.revision != null ? `preview: ${tokenEntity} r${state.revision}` : `preview: ${tokenEntity} draft ${state.draftId}`}
              data-preview-src={src}
              data-frame-build={rebuilds}
              src={previewHost ? undefined : src} />
      <CanvasInspectorOverlay doc={doc}
                              state={state}
                              session={session}
                              connected={link.connected}
                              inspecting={inspecting}
                              boxes={link.boxes}
                              slots={link.slots}
                              byId={overlay.byId}
                              overlayRef={link.overlayRef}
                              stageSize={overlay.stageSize}
                              marked={overlay.marked}
                              markedRect={overlay.markedRect}
                              landingBox={overlay.landingBox}
                              restingSlots={overlay.restingSlots}
                              hoveredBox={overlay.hoveredBox}
                              hoverCtrl={link.hoveredCtrl || ctrlHeld}
                              pickedBoxes={overlay.pickedBoxes}
                              selectedBox={overlay.selectedBox}
                              selectedNode={overlay.selectedNode}
                              settingsShown={pop.settingsShown}
                              showSettings={overlay.showSettings}
                              settingsLoading={pop.settingsLoading}
                              gluedGhost={overlay.gluedGhost}
                              ghostOnSeam={overlay.ghostOnSeam}
                              freeGhosts={overlay.freeGhosts}
                              onToggleSettings={() => pop.setSettingsShown((shown) => !shown)}
                              onPickPlace={overlay.pickPlace}
                              onHoverAdd={overlay.setHoveredAdd} />
      <CanvasStagePopovers preview={preview}
                           fullscreen={fullscreen}
                           inspecting={inspecting}
                           session={session}
                           state={state}
                           pattern={pattern}
                           bridgeId={bridgeId}
                           previewHref={previewHref}
                           frameRef={link.frameRef}
                           openChromeNode={openChromeNode}
                           chromeRootOf={chromeRootOf}
                           openToolNode={toolCtrl.openToolNode}
                           toolStateAccess={toolCtrl.toolStateAccess}
                           onCloseTool={toolCtrl.closeTool}
                           insertPlacement={overlay.insertPlacement}
                           updatesOpen={up.open}
                           upgradeGroups={up.groups}
                           updating={up.updating}
                           onCancelUpdates={() => up.setOpen(false)}
                           onConfirmUpdates={(selected) => void up.runUpdates(selected)}
                           publishAsk={pub.publishAsk}
                           liveOfPage={pub.liveOfPage}
                           publishingBusy={pub.publishingBusy}
                           publishError={pub.publishError}
                           onCancelPublish={() => pub.setPublishAsk(false)}
                           onConfirmPublish={pub.confirmPublish}
                           showSettings={overlay.showSettings}
                           selectedNode={overlay.selectedNode}
                           settingsAway={overlay.settingsAway}
                           settingsPlacement={overlay.settingsPlacement}
                           popoverSize={pop.popoverSize}
                           onResizePopover={pop.resizePopover}
                           onPopoverContent={pop.tellPopoverContent}
                           onSettingsLoading={pop.tellSettingsLoading}
                           onCloseSettings={overlay.isRootSelected ? () => pop.setPageSettingsFor(null) : () => pop.setSettingsShown(false)}
                           settingsSeam={overlay.settingsSeam}
                           ghostOnSeam={overlay.ghostOnSeam}
                           onPickPlace={overlay.pickPlace}
                           onHoverAdd={overlay.setHoveredAdd}
                           stageSize={overlay.stageSize}
                           versions={up.upgrades.versions}
                           takesDrafts={takesDrafts}
                           paletteDrafts={paletteDrafts}
                           pageOverrides={pageOverrides} />
    </div>
  );
}

export function CanvasViewport(props: ICanvasViewportProps): ReactElement {
  const { state, session, fullscreen, markInteractive, markHovered, markLeft } = props;
  return (
    <TooltipHost>
      <div className={`canvas-view dock-panel-flush${fullscreen ? ' canvas-view--fullscreen' : ''}`}
           data-canvas={state.pageName ?? undefined}
           data-fullscreen={fullscreen || undefined}
           onPointerDownCapture={markInteractive}
           onPointerEnter={markHovered}
           onPointerLeave={() => {
             session.hoverNode(null);
             markLeft();
           }}>
        <CanvasActionBar props={props} />
        <CanvasStageBody props={props} />
      </div>
    </TooltipHost>
  );
}
