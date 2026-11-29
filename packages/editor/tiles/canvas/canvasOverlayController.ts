// Controller hooks computing Canvas overlay boxes, ghosts, settings placement, and tool selection.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';
import { useDi, useDiOptional } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { PageTreeOps } from '@mosetta/content';
import type { EditingSession, IBlueprintNodeDoc, IEditingState, IInsertionPoint } from '@mosetta/content';
import type { IPrefabTree } from '../content/contentCommon';
import { ensureSettingsPanels } from '../content/nodeSettings';
import { isPartId, prefabPartOf } from '../content/prefabParts';
import { WORKSPACE_TOKEN } from '../workbench/workspace';
import { LANDING_NODE_ID } from '../previewBridge/previewBridgeCommon';
import type { INodeBox, ISlotBox } from '../previewBridge/previewBridgeCommon';
import { EDITOR_TOOLS_TOKEN } from './canvasTools';
import type { IToolNode } from './canvasTools';
import type { IPopoverContent } from './settingsPopover';
import { PopoverPlacer } from './popoverPlacement';
import type { IPopoverPlacement, IRect, ISeam } from './popoverPlacement';
import { ScrollWatch } from './scrollWatch';
import { TAG_HEIGHT } from './ghosts';
import type { TAxis } from './ghosts';
import { PopoverSizeStore } from './popoverSize';
import type { IPopoverSize } from './popoverSize';
import { CanvasOverlayModel } from './canvasOverlayModel';
import type { IAddPoint, IGhost } from './canvasOverlayModel';
import type { IPreviewLink } from './canvasPreviewLink';

export interface ICanvasToolSelection {
  readonly tools: readonly IToolNode[];
  readonly openToolNode: IToolNode | null;
  readonly toggleTool: (id: string) => void;
  readonly closeTool: () => void;
  readonly toolStateAccess: { read(): string | null; write(next: string | null): void };
}

export function useCanvasToolSelection(preview: boolean, dockTabId: string | null): ICanvasToolSelection {
  const editorTools = useDiOptional(EDITOR_TOOLS_TOKEN);
  const toolDesk = useDiOptional(WORKSPACE_TOKEN);
  const tools = preview ? [] : editorTools?.list() ?? [];
  const remembered = toolDesk && dockTabId ? toolDesk.toolOf(dockTabId) : null;
  const [openTool, setOpenTool] = useState<string | null>(() => (preview ? null : remembered?.tool ?? null));
  const toolState = useRef<string | null>(remembered?.state ?? null);
  useEffect(() => {
    if (toolDesk && dockTabId) toolDesk.setTool(dockTabId, openTool ? { tool: openTool, state: toolState.current } : null);
  }, [toolDesk, dockTabId, openTool]);
  const openToolNode = tools.find((node) => node.id === openTool) ?? null;
  return {
    tools,
    openToolNode,
    toggleTool: (id: string) => {
      toolState.current = null;
      setOpenTool((open) => (open === id ? null : id));
    },
    closeTool: () => {
      toolState.current = null;
      setOpenTool(null);
    },
    toolStateAccess: {
      read: () => toolState.current,
      write: (next: string | null) => {
        toolState.current = next;
        if (toolDesk && dockTabId && openToolNode) toolDesk.setTool(dockTabId, { tool: openToolNode.id, state: next });
      },
    },
  };
}

export interface ICanvasSettingsPopoverControls {
  readonly popoverSize: IPopoverSize;
  readonly resizePopover: (size: IPopoverSize) => void;
  readonly popoverContent: IPopoverContent;
  readonly tellPopoverContent: (content: IPopoverContent) => void;
  readonly settingsLoading: boolean;
  readonly tellSettingsLoading: (loading: boolean) => void;
  readonly pageSettingsOpen: boolean;
  readonly setPageSettingsFor: (key: string | null) => void;
  readonly settingsShown: boolean;
  readonly setSettingsShown: (next: boolean | ((prev: boolean) => boolean)) => void;
}

export function useCanvasSettingsPopoverState(
  selectedId: string | null,
  docId: string | undefined,
  docKey: string,
): ICanvasSettingsPopoverControls {
  const [popoverSize, setPopoverSize] = useState<IPopoverSize>(() => PopoverSizeStore.read(PopoverSizeStore.localStorageOrNull()));
  const resizePopover = useCallback((size: IPopoverSize) => {
    setPopoverSize(size);
    PopoverSizeStore.write(PopoverSizeStore.localStorageOrNull(), size);
  }, []);
  const [popoverContent, setPopoverContent] = useState<IPopoverContent>({ height: 0, wide: false });
  const tellPopoverContent = useCallback((content: IPopoverContent) => setPopoverContent(content), []);
  const [settingsLoading, setSettingsLoading] = useState(false);
  const tellSettingsLoading = useCallback((loading: boolean) => setSettingsLoading(loading), []);
  const [pageSettingsFor, setPageSettingsFor] = useState<string | null>(null);
  const pageSettingsOpen = pageSettingsFor === docKey && selectedId === docId;
  const [settingsShown, setSettingsShown] = useState(false);
  const [settingsSelection, setSettingsSelection] = useState(selectedId);
  if (settingsSelection !== selectedId) {
    setSettingsSelection(selectedId);
    setSettingsShown(false);
  }
  useEffect(() => {
    if (selectedId !== docId) setPageSettingsFor(null);
  }, [selectedId, docId]);
  return {
    popoverSize, resizePopover, popoverContent, tellPopoverContent,
    settingsLoading, tellSettingsLoading, pageSettingsOpen, setPageSettingsFor,
    settingsShown, setSettingsShown,
  };
}

export interface ICanvasOverlayState {
  readonly byId: ReadonlyMap<string, INodeBox>;
  readonly selectedBox: INodeBox | undefined;
  readonly hoveredBox: INodeBox | undefined;
  readonly pickedBoxes: readonly INodeBox[];
  readonly selectedNode: IBlueprintNodeDoc | null;
  readonly isRootSelected: boolean;
  readonly showSettings: boolean;
  readonly stageSize: { width: number; height: number };
  readonly settingsPlacement: IPopoverPlacement;
  readonly settingsSeam: ISeam | null;
  readonly settingsAway: boolean;
  readonly landingBox: INodeBox | undefined;
  readonly gluedGhost: IGhost | undefined;
  readonly ghostOnSeam: IGhost | undefined;
  readonly freeGhosts: readonly IGhost[];
  readonly marked: IAddPoint | null;
  readonly markedRect: IRect | null;
  readonly insertPlacement: IPopoverPlacement | null;
  readonly restingSlots: readonly { readonly slot: ISlotBox; readonly area: NonNullable<ISlotBox['area']> }[];
  readonly pickPlace: (at: IInsertionPoint) => void;
  readonly setHoveredAdd: (point: IAddPoint | null) => void;
}

function resolveSelectedNode(
  doc: IEditingState['doc'],
  selectedId: string | null,
  treeOf: (reference: string) => IPrefabTree | null,
): IBlueprintNodeDoc | null {
  if (!doc || !selectedId) return null;
  const direct = PageTreeOps.findNode(doc, selectedId);
  if (direct) return direct;
  const part = isPartId(selectedId) ? prefabPartOf(doc, selectedId, treeOf) : null;
  return part ? { ...part.node, id: selectedId } : null;
}

function computeSettingsPlacement(options: {
  readonly link: IPreviewLink;
  readonly selectedBox: INodeBox | undefined;
  readonly stageSize: { width: number; height: number };
  readonly pop: ICanvasSettingsPopoverControls;
}): IPopoverPlacement {
  const { link, selectedBox, stageSize, pop } = options;
  if (pop.pageSettingsOpen) return CanvasOverlayModel.pageSettingsPlacement(pop.popoverSize.width, stageSize);
  const width = pop.popoverContent.wide
    ? Math.max(pop.popoverSize.width, CanvasOverlayModel.wideFieldWidth(link.stageRef.current, stageSize.width))
    : pop.popoverSize.width;
  return PopoverPlacer.place(selectedBox ?? null, stageSize, {
    top: 8, width, contentHeight: pop.popoverContent.height, gap: -2, gapAbove: TAG_HEIGHT,
  });
}

function isSettingsEligible(options: {
  readonly state: IEditingState;
  readonly preview: boolean;
  readonly inspecting: boolean;
  readonly panelCount: number;
  readonly selectedNode: IBlueprintNodeDoc | null;
}): boolean {
  const { state, preview, inspecting, panelCount, selectedNode } = options;
  return !preview && panelCount === 0 && selectedNode !== null && inspecting
    && !state.insertionPoint && state.multiSelectedIds.length === 0 && !state.movingNodeId;
}

function stageSizeOf(link: IPreviewLink): { width: number; height: number } {
  if (link.viewport) return link.viewport;
  return { width: link.stageRef.current?.clientWidth ?? 800, height: link.stageRef.current?.clientHeight ?? 600 };
}

function resolveSettingsLayout(options: {
  readonly state: IEditingState;
  readonly link: IPreviewLink;
  readonly preview: boolean;
  readonly inspecting: boolean;
  readonly panelCount: number;
  readonly selectedNode: IBlueprintNodeDoc | null;
  readonly selectedBox: INodeBox | undefined;
  readonly pop: ICanvasSettingsPopoverControls;
}) {
  const { state, link, preview, inspecting, panelCount, selectedNode, selectedBox, pop } = options;
  const isRootSelected = selectedNode !== null && selectedNode.id === state.doc?.id;
  const settingsAsked = isRootSelected ? pop.pageSettingsOpen : pop.settingsShown || selectedBox === undefined;
  const showSettings = settingsAsked && isSettingsEligible({ state, preview, inspecting, panelCount, selectedNode });
  const stageSize = stageSizeOf(link);
  const settingsPlacement = computeSettingsPlacement({ link, selectedBox, stageSize, pop });
  const settingsSeam = !pop.pageSettingsOpen && selectedBox ? PopoverPlacer.seamOf(settingsPlacement, selectedBox) : null;
  const settingsAway = link.scrolling || (!pop.pageSettingsOpen && selectedBox !== undefined && ScrollWatch.outOfSight(selectedBox, stageSize));
  return { isRootSelected, showSettings, stageSize, settingsPlacement, settingsSeam, settingsAway };
}

function resolveMarkedArea(marked: IAddPoint | null, liveSlots: readonly ISlotBox[]): IRect | null {
  if (!marked || marked.target.of !== 'container') return null;
  const slot = liveSlots.find((s) => s.ownerId === marked.at.parentId && s.slot === marked.at.slot);
  return slot ? CanvasOverlayModel.drawableArea(slot) : null;
}

function resolveGhostPresentation(options: {
  readonly ghosts: readonly IGhost[];
  readonly point: IInsertionPoint | null;
  readonly hoveredAdd: IAddPoint | null;
  readonly pointerAtEnd: boolean;
  readonly showSettings: boolean;
  readonly settingsLoading: boolean;
  readonly settingsSeam: ISeam | null;
  readonly pickedCount: number;
  readonly liveSlots: readonly ISlotBox[];
  readonly selectedId: string | null;
  readonly landingBox: INodeBox | undefined;
  readonly selectedBox: INodeBox | undefined;
  readonly stageSize: { width: number; height: number };
}) {
  const { ghosts, point, hoveredAdd, pointerAtEnd, showSettings, settingsLoading, settingsSeam, pickedCount, liveSlots, selectedId, landingBox, selectedBox, stageSize } = options;
  const shownGhosts = ghosts.filter((ghost) => ghost.side === 'inside' || (ghost.side === 'end') === pointerAtEnd);
  const gluedGhost = shownGhosts.find((ghost) => ghost.place !== 'free');
  const seamReady = showSettings && !settingsLoading && settingsSeam?.edge === 'top' && pickedCount === 0;
  const ghostOnSeam = seamReady && gluedGhost?.place === 'bottom' ? gluedGhost : undefined;
  const freeGhosts = shownGhosts.filter((ghost) => ghost.place === 'free');
  const pickedGhost = point
    ? ghosts.find((g) => g.point.at.parentId === point.parentId && g.point.at.slot === point.slot && g.point.at.index === point.index)
    : undefined;
  const hovered = hoveredAdd && shownGhosts.some((g) => g.point.key === hoveredAdd.key) ? hoveredAdd : null;
  const marked = pickedGhost?.point ?? (point ? null : hovered);
  const markedRect = resolveMarkedArea(marked, liveSlots);
  const insertPlacement = CanvasOverlayModel.computeInsertPlacement({ point, landingBox, pickedGhost, selectedBox, stageSize });
  const restingSlots = marked ? [] : liveSlots
    .filter((slot) => slot.ownerId === selectedId)
    .map((slot) => ({ slot, area: CanvasOverlayModel.drawableArea(slot) }))
    .filter((entry): entry is { slot: ISlotBox; area: NonNullable<ISlotBox['area']> } => entry.area !== null);
  return { gluedGhost, ghostOnSeam, freeGhosts, marked, markedRect, insertPlacement, restingSlots };
}

export function useCanvasOverlayState(options: {
  readonly session: EditingSession;
  readonly state: IEditingState;
  readonly link: IPreviewLink;
  readonly preview: boolean;
  readonly inspecting: boolean;
  readonly ctrlHeld: boolean;
  readonly pointerAtEnd: boolean;
  readonly sideRef: RefObject<{ rect: IRect | null; axis: TAxis }>;
  readonly pop: ICanvasSettingsPopoverControls;
  readonly prefabTreeOf: (reference: string) => IPrefabTree | null;
}): ICanvasOverlayState {
  const { session, state, link, preview, inspecting, ctrlHeld, pointerAtEnd, sideRef, pop, prefabTreeOf } = options;
  const workbenchDi = useDi(DI_CONTAINER_TOKEN);
  const settingsPanels = ensureSettingsPanels(workbenchDi);
  const panelCount = useSyncExternalStore(settingsPanels.subscribe, settingsPanels.snapshot, settingsPanels.snapshot);
  const [hoveredAdd, setHoveredAdd] = useState<IAddPoint | null>(null);

  const selectedId = state.selectedNodeId;
  const byId = useMemo(() => new Map(link.boxes.map((box) => [box.id, box])), [link.boxes]);
  const partById = useMemo(() => new Map(link.parts.map((box) => [box.id, box])), [link.parts]);
  const boxOf = (id: string): INodeBox | undefined => byId.get(id) ?? partById.get(id);
  const selectedBox = selectedId ? boxOf(selectedId) : undefined;
  const hoveredShownId = link.hoveredCtrl || ctrlHeld ? link.hoveredId : link.hoveredPart ?? link.hoveredId;
  const hoveredBox = hoveredShownId && hoveredShownId !== selectedId ? boxOf(hoveredShownId) : undefined;
  const pickedBoxes = state.multiSelectedIds.map((id) => byId.get(id)).filter((box) => box !== undefined);
  const selectedNode = resolveSelectedNode(state.doc, selectedId, prefabTreeOf);
  const layout = resolveSettingsLayout({ state, link, preview, inspecting, panelCount, selectedNode, selectedBox, pop });

  const point = state.insertionPoint;
  useEffect(() => setHoveredAdd(null), [point]);
  const pickPlace = (at: IInsertionPoint): void => {
    const chosen = point?.parentId === at.parentId && point.slot === at.slot && point.index === at.index;
    session.setInsertionPoint(chosen ? null : at);
  };
  const landingBox = point ? byId.get(LANDING_NODE_ID) : undefined;
  const liveSlots = useMemo(() => (point && landingBox
    ? link.slots.map((slot) => (slot.ownerId === point.parentId && slot.slot === point.slot ? { ...slot, filled: Math.max(0, slot.filled - 1) } : slot))
    : link.slots), [link.slots, point, landingBox]);
  const ghosts = useMemo(
    () => CanvasOverlayModel.computeGhosts({ doc: state.doc, revision: state.revision, selectedId, liveSlots, byId }),
    [state.doc, state.revision, selectedId, liveSlots, byId],
  );
  sideRef.current = CanvasOverlayModel.computeSideTarget({ doc: state.doc, selectedId, selectedBox, byId, viewport: link.viewport, ghosts });

  const presentation = resolveGhostPresentation({
    ghosts, point, hoveredAdd, pointerAtEnd, showSettings: layout.showSettings,
    settingsLoading: pop.settingsLoading, settingsSeam: layout.settingsSeam,
    pickedCount: pickedBoxes.length, liveSlots, selectedId, landingBox, selectedBox, stageSize: layout.stageSize,
  });

  return {
    byId, selectedBox, hoveredBox, pickedBoxes, selectedNode, landingBox, pickPlace, setHoveredAdd,
    ...layout,
    ...presentation,
  };
}
