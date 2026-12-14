// Popovers, chrome cards, tool panels, and publish/upgrade modals mounted over the Canvas stage:
// the settings and insert popovers from the frame's corner (inside the sheet), the rest over the stage.
import type { ReactElement, RefObject } from 'react';
import type { EditingSession, IBlueprintNodeDoc, IEditingState, IInsertionPoint } from '@mosetta/content';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import type { IPaletteDrafts } from '../content/contentCommon';
import type { IUpgradeGroup, useUpgrades } from '../content/blockUpgrades';
import { UpdatesModal } from '../content/updatesModal';
import { PublishModal } from '../content/publishModal';
import { BlockDraftRules } from './blockDrafts';
import type { IChromeNode } from './chromeNodes';
import { ChromeCard } from './providerChrome';
import type { IToolNode } from './canvasTools';
import { ToolPanel } from './toolPanel';
import { InsertPopover } from './insertPopover';
import { SettingsPopover } from './settingsPopover';
import type { IPopoverContent } from './settingsPopover';
import type { IPopoverPlacement, ISeam } from './popoverPlacement';
import type { IPopoverSize } from './popoverSize';
import { CanvasOverlayModel } from './canvasOverlayModel';
import type { IAddPoint, IGhost } from './canvasOverlayModel';
import { GhostTab } from './canvasInspectorBox';

export interface ICanvasStagePopoversProps {
  readonly preview: boolean;
  readonly fullscreen: boolean;
  readonly inspecting: boolean;
  readonly session: EditingSession;
  readonly state: IEditingState;
  readonly pattern: string;
  readonly bridgeId: string;
  readonly previewHref: string;
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
  readonly openChromeNode: IChromeNode | null;
  readonly chromeRootOf: (node: IChromeNode) => string;
  readonly openToolNode: IToolNode | null;
  readonly toolStateAccess: { read(): string | null; write(next: string | null): void };
  readonly onCloseTool: () => void;
  readonly insertPlacement: IPopoverPlacement | null;
  readonly updatesOpen: boolean;
  readonly upgradeGroups: readonly IUpgradeGroup[];
  readonly updating: boolean;
  readonly onCancelUpdates: () => void;
  readonly onConfirmUpdates: (selected: ReadonlySet<string>) => void;
  readonly publishAsk: boolean;
  readonly liveOfPage: number | null;
  readonly publishingBusy: boolean;
  readonly publishError: string | null;
  readonly onCancelPublish: () => void;
  readonly onConfirmPublish: (title: string) => void;
  readonly showSettings: boolean;
  readonly selectedNode: IBlueprintNodeDoc | null;
  readonly settingsAway: boolean;
  readonly settingsPlacement: IPopoverPlacement;
  readonly popoverSize: IPopoverSize;
  readonly onResizePopover: (size: IPopoverSize) => void;
  readonly onPopoverContent: (content: IPopoverContent) => void;
  readonly onSettingsLoading: (loading: boolean) => void;
  readonly onCloseSettings: () => void;
  readonly settingsSeam: ISeam | null;
  readonly ghostOnSeam: IGhost | undefined;
  readonly onPickPlace: (at: IInsertionPoint) => void;
  readonly onHoverAdd: (point: IAddPoint | null) => void;
  readonly stageSize: { width: number; height: number };
  readonly versions: ReturnType<typeof useUpgrades>['versions'];
  readonly takesDrafts: boolean;
  readonly paletteDrafts: readonly IPaletteDrafts[];
  readonly pageOverrides: string | undefined;
}

function StageModals({ props }: { readonly props: ICanvasStagePopoversProps }): ReactElement | null {
  const { state, pattern, updatesOpen, upgradeGroups, updating, onCancelUpdates, onConfirmUpdates, publishAsk, liveOfPage, publishingBusy, publishError, onCancelPublish, onConfirmPublish } = props;
  if (typeof document === 'undefined') return null;
  const { draftId, pageName, target } = state;
  const showPublish = publishAsk && draftId !== null && pageName !== null && target !== null;
  return (
    <>
      {updatesOpen && upgradeGroups.length > 0 ? (
        <UpdatesModal host={document}
                      groups={upgradeGroups}
                      busy={updating}
                      onCancel={onCancelUpdates}
                      onConfirm={onConfirmUpdates} />
      ) : null}
      {showPublish ? (
        <PublishModal host={document}
                      noun={state.kind === 'prefabs' ? 'prefab' : 'page'}
                      route={state.kind === 'prefabs' ? pageName : pattern}
                      suggested={(state.doc as { title?: string } | null)?.title ?? draftId.slice(0, 8)}
                      live={liveOfPage}
                      publishing={publishingBusy}
                      error={publishError}
                      onCancel={onCancelPublish}
                      onConfirm={onConfirmPublish} />
      ) : null}
    </>
  );
}

export function knownPalettesOf(
  paletteDrafts: readonly IPaletteDrafts[],
  versions: ICanvasStagePopoversProps['versions'],
  doc: IEditingState['doc'],
): ReadonlySet<string> {
  const set = new Set<string>();
  for (const entry of paletteDrafts) set.add(entry.palette);
  for (const ns of versions.namespaces()) set.add(ns);
  for (const ref of CanvasOverlayModel.referencesOf(doc)) {
    const parsed = parseBlueprintRef(ref);
    if (parsed) set.add(parsed.pkg);
  }
  return set;
}

function StageSettingsPopover({ props }: { readonly props: ICanvasStagePopoversProps }): ReactElement | null {
  const { showSettings, selectedNode, session, state, settingsAway, settingsPlacement, popoverSize, onResizePopover, onPopoverContent, onSettingsLoading, onCloseSettings, settingsSeam, ghostOnSeam, onPickPlace, onHoverAdd, stageSize, versions, takesDrafts, paletteDrafts, pageOverrides } = props;
  if (!showSettings || !selectedNode) return null;
  const knownPalettes = knownPalettesOf(paletteDrafts, versions, state.doc);
  return (
    <SettingsPopover session={session}
                     state={state}
                     hidden={settingsAway}
                     placement={settingsPlacement}
                     size={popoverSize}
                     onResize={onResizePopover}
                     onContent={onPopoverContent}
                     onLoading={onSettingsLoading}
                     onClose={onCloseSettings}
                     seam={settingsSeam}
                     seamGhost={ghostOnSeam ? (
                       <GhostTab ghost={ghostOnSeam}
                                 onPick={onPickPlace}
                                 onHover={onHoverAdd} />
                     ) : null}
                     stage={stageSize}
                     reference={selectedNode.reference}
                     placed={versions.placedAt(selectedNode.reference)}
                     drafts={takesDrafts ? BlockDraftRules.draftsOfBlock(paletteDrafts, selectedNode.reference) : undefined}
                     draft={BlockDraftRules.draftOfBlock(pageOverrides, selectedNode.reference, knownPalettes)}
                     onDraft={takesDrafts
                       ? (draft) => session.setPreviewOverride(BlockDraftRules.withBlockDraft(pageOverrides, selectedNode.reference, draft, knownPalettes))
                       : undefined} />
  );
}

/** The panels that cover the stage itself: the providers' chrome, an open tool, and the modals. */
export function CanvasStagePanels(props: ICanvasStagePopoversProps): ReactElement {
  const { preview, fullscreen, session, bridgeId, previewHref, frameRef, openChromeNode, chromeRootOf, openToolNode, toolStateAccess, onCloseTool } = props;
  return (
    <>
      {!preview && !fullscreen && openChromeNode ? (
        <ChromeCard node={openChromeNode}
                    rootReference={chromeRootOf(openChromeNode)} />
      ) : null}
      {!fullscreen && openToolNode ? (
        <ToolPanel key={openToolNode.id}
                   node={openToolNode}
                   instance={bridgeId}
                   session={session}
                   previewHref={previewHref}
                   frame={frameRef}
                   state={toolStateAccess}
                   onClose={onCloseTool} />
      ) : null}
      <StageModals props={props} />
    </>
  );
}

/** The popovers placed from the frame's corner: where a block is, and where one may go. */
export function CanvasSheetPopovers(props: ICanvasStagePopoversProps): ReactElement {
  const { fullscreen, inspecting, session, state, insertPlacement } = props;
  const point = state.insertionPoint;
  return (
    <>
      {point && insertPlacement && inspecting && !fullscreen ? (
        <InsertPopover session={session}
                       point={point}
                       placement={insertPlacement} />
      ) : null}
      <StageSettingsPopover props={props} />
    </>
  );
}
