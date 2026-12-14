// Pure geometry, tree-inspection, and ghost-placement logic for Canvas.
import { DEFAULT_SLOT, PageTreeOps, unitOf } from '@mosetta/content';
import type { IBlueprintNodeDoc, IInsertionPoint, IPageDoc } from '@mosetta/content';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import type { INodeBox, ISlotBox } from '../previewBridge/previewBridgeCommon';
import { GhostGeometry, TAG_HEIGHT } from './ghosts';
import type { TAxis } from './ghosts';
import { PopoverPlacer } from './popoverPlacement';
import type { IPopoverPlacement, IRect } from './popoverPlacement';

export const SIDE_TAB_MAX_HEIGHT = 48;
export const INSERT_POPOVER_WIDTH = 320;
export const RESIZE_MEASURE_MS = 120;
export const SCROLL_LULL_MS = 600;
/** how far a reported viewport may sit from the frame's own box and still be the same frame */
export const VIEWPORT_MATCH_PX = 1;
/** the longest the overlay waits for a measurement of the frame it draws on before showing what it has */
export const STALE_GEOMETRY_MS = 2000;

export interface ICanvasSettings {
  readonly paletteSlot?: string;
}

export type TAddTarget = { readonly of: 'container' } | { readonly of: 'page' };

export interface IAddPoint {
  readonly key: string;
  readonly title: string;
  readonly testId:
    | 'inspector-add-child-before-button'
    | 'inspector-add-child-after-button'
    | 'inspector-add-before-button'
    | 'inspector-add-after-button';
  readonly at: IInsertionPoint;
  readonly target: TAddTarget;
}

export type TGhostPlace = 'top' | 'bottom' | 'left' | 'right' | 'free';

export interface IGhost {
  readonly point: IAddPoint;
  readonly place: TGhostPlace;
  readonly at: { readonly x: number; readonly y: number } | null;
  readonly words: string;
  readonly side: 'start' | 'end' | 'inside';
}

export type TVersionBadge
  = | { readonly kind: 'draft'; readonly name: string; readonly saving: boolean }
    | { readonly kind: 'revision'; readonly rev: number; readonly status: 'published' | 'archived' | null };

export interface INewDraftControl {
  readonly busy: boolean;
  readonly onNewDraft: () => void;
}

export interface IUpdatesControl {
  readonly count: number;
  readonly onOpen: () => void;
}

export interface IPublishControl {
  readonly busy: boolean;
  readonly dirty: boolean;
  readonly onPublish: () => void;
}

export interface IToolFace {
  readonly id: string;
  readonly label: string;
  readonly iconUrl?: string;
}

/** Pure domain model for Canvas overlay geometry, ghost placement, and tree lookups. */
export class CanvasOverlayModel {
  static shortName(reference: string): string {
    return parseBlueprintRef(reference)?.tile ?? reference;
  }

  static slotLabel(owner: string, slot: string): string {
    return `${owner}#${slot}`;
  }

  static hasRoom(slot: ISlotBox): boolean {
    return slot.max === 'many' || slot.filled < slot.max;
  }

  static drawableArea(slot: ISlotBox): NonNullable<ISlotBox['area']> | null {
    return slot.area && slot.area.width > 0 && slot.area.height > 0 ? slot.area : null;
  }

  static referencesOf(node: IBlueprintNodeDoc | IPageDoc | null): string[] {
    if (!node) return [];
    return (node.children ?? []).reduce<string[]>(
      (all, child) => [...all, ...CanvasOverlayModel.referencesOf(child)],
      [node.reference],
    );
  }

  static unitNodeIds(node: IBlueprintNodeDoc | IPageDoc): string[] {
    return (node.children ?? []).reduce<string[]>(
      (all, child) => [...all, ...(unitOf(child.reference) ? [child.id] : []), ...CanvasOverlayModel.unitNodeIds(child)],
      [],
    );
  }

  static parentOfNode(root: IPageDoc | IBlueprintNodeDoc, id: string): IBlueprintNodeDoc | null {
    for (const child of root.children ?? []) {
      if (child.id === id) return root;
      const deeper = CanvasOverlayModel.parentOfNode(child, id);
      if (deeper) return deeper;
    }
    return null;
  }

  static wideFieldWidth(stage: HTMLElement | null, stageWidth: number): number {
    const view = stage?.ownerDocument.defaultView;
    const shown = stage?.getBoundingClientRect().width ?? 0;
    const scale = shown > 0 && stageWidth > 0 ? shown / stageWidth : 1;
    const half = (view?.innerWidth ?? stageWidth * 2) / 2 / scale;
    return Math.min(stageWidth - 16, Math.round(half + 64));
  }

  static pageSettingsPlacement(popoverWidth: number, stageSize: { width: number; height: number }): IPopoverPlacement {
    const width = Math.min(popoverWidth, stageSize.width - 16);
    const y = 8;
    return {
      x: Math.max(8, stageSize.width - width - 8),
      y,
      width,
      maxHeight: Math.max(160, stageSize.height - y - 8),
      fromBottom: false,
      side: 'below',
    };
  }

  static computeGhosts(options: {
    readonly doc: IPageDoc | null;
    readonly revision: number | null;
    readonly selectedId: string | null;
    readonly liveSlots: readonly ISlotBox[];
    readonly byId: ReadonlyMap<string, INodeBox>;
  }): IGhost[] {
    const { doc, revision, selectedId, liveSlots, byId } = options;
    if (!doc || revision != null) return [];
    if (!selectedId || selectedId === doc.id) {
      return CanvasOverlayModel.rootGhosts(doc, byId);
    }
    const found: IGhost[] = [];
    for (const slot of liveSlots.filter((s) => s.ownerId === selectedId && CanvasOverlayModel.hasRoom(s) && s.filled === 0)) {
      const area = CanvasOverlayModel.drawableArea(slot);
      const inside = CanvasOverlayModel.slotLabel(CanvasOverlayModel.nameOf(slot.ownerId, byId), slot.slot);
      const into = CanvasOverlayModel.pointAt({
        parentId: slot.ownerId, slotName: slot.slot, index: 0, title: `add into ${inside}`, testId: 'inspector-add-child-after-button',
      });
      found.push({
        point: into,
        place: 'free',
        at: area ? { x: area.x, y: area.y } : { x: slot.x, y: slot.y },
        words: CanvasOverlayModel.capitalized(into.title),
        side: 'inside',
      });
    }
    found.push(...CanvasOverlayModel.siblingGhosts({ doc, selectedId, liveSlots, byId }));
    return found;
  }

  static computeSideTarget(options: {
    readonly doc: IPageDoc | null;
    readonly selectedId: string | null;
    readonly selectedBox: INodeBox | undefined;
    readonly byId: ReadonlyMap<string, INodeBox>;
    readonly viewport: { readonly width: number; readonly height: number } | null;
    readonly ghosts: readonly IGhost[];
  }): { rect: IRect | null; axis: TAxis } {
    const { doc, selectedId, selectedBox, byId, viewport, ghosts } = options;
    const sideGhost = ghosts.find((ghost) => ghost.side !== 'inside');
    const axis: TAxis = sideGhost?.place === 'left' || sideGhost?.place === 'right' ? 'row' : 'column';
    if (selectedId && selectedId !== doc?.id) {
      return { rect: selectedBox ?? null, axis };
    }
    const pageBlocks = (doc?.children ?? []).map((child) => byId.get(child.id)).filter((box) => box !== undefined);
    if (!pageBlocks.length) return { rect: null, axis };
    const last = pageBlocks[pageBlocks.length - 1];
    return {
      rect: { x: 0, y: pageBlocks[0].y, width: viewport?.width ?? 0, height: last.y + last.height - pageBlocks[0].y },
      axis,
    };
  }

  static computeInsertPlacement(options: {
    readonly point: IInsertionPoint | null;
    readonly landingBox: INodeBox | undefined;
    readonly pickedGhost: IGhost | undefined;
    readonly selectedBox: INodeBox | undefined;
    readonly stageSize: { width: number; height: number };
  }): IPopoverPlacement | null {
    const { point, landingBox, pickedGhost, selectedBox, stageSize } = options;
    if (!point) return null;
    const anchor = landingBox
      ?? (pickedGhost?.place !== 'free' ? selectedBox : undefined)
      ?? (pickedGhost?.at ? { ...pickedGhost.at, width: INSERT_POPOVER_WIDTH / 2, height: TAG_HEIGHT } : null);
    return PopoverPlacer.place(anchor, stageSize, { top: 44, width: INSERT_POPOVER_WIDTH, minHeight: 260 });
  }

  /** the region a container's add point offers, as the preview renders it now */
  static markedAreaOf(marked: IAddPoint | null, liveSlots: readonly ISlotBox[]): IRect | null {
    if (!marked || marked.target.of !== 'container') return null;
    const slot = liveSlots.find((s) => s.ownerId === marked.at.parentId && s.slot === marked.at.slot);
    return slot ? CanvasOverlayModel.drawableArea(slot) : null;
  }

  static nameOf(nodeId: string, byId: ReadonlyMap<string, INodeBox>): string {
    const box = byId.get(nodeId);
    return box ? CanvasOverlayModel.shortName(box.reference) : nodeId;
  }

  private static capitalized(title: string): string {
    return `${title.charAt(0).toUpperCase()}${title.slice(1)}`;
  }

  private static pointAt(input: {
    readonly parentId: string;
    readonly slotName: string;
    readonly index: number;
    readonly title: string;
    readonly testId: IAddPoint['testId'];
    readonly target?: TAddTarget;
  }): IAddPoint {
    const { parentId, slotName, index, title, testId, target = { of: 'container' } } = input;
    return {
      key: `${parentId}:${slotName}:${index}`,
      title,
      testId,
      at: { parentId, slot: slotName, index, label: title },
      target,
    };
  }

  private static rootGhosts(doc: IPageDoc, byId: ReadonlyMap<string, INodeBox>): IGhost[] {
    const children = doc.children ?? [];
    const drawn = children.map((child) => byId.get(child.id)).filter((box) => box !== undefined);
    if (!drawn.length) {
      const first = CanvasOverlayModel.pointAt({
        parentId: doc.id, slotName: DEFAULT_SLOT, index: 0, title: 'add the first block', testId: 'inspector-add-child-after-button', target: { of: 'page' },
      });
      return [{ point: first, place: 'free', at: { x: 8, y: 8 }, words: CanvasOverlayModel.capitalized(first.title), side: 'inside' }];
    }
    const first = drawn[0];
    const last = drawn[drawn.length - 1];
    const start = CanvasOverlayModel.pointAt({
      parentId: doc.id, slotName: DEFAULT_SLOT, index: 0, title: `add above ${CanvasOverlayModel.nameOf(children[0].id, byId)}`, testId: 'inspector-add-child-before-button', target: { of: 'page' },
    });
    const end = CanvasOverlayModel.pointAt({
      parentId: doc.id, slotName: DEFAULT_SLOT, index: children.length, title: `add below ${CanvasOverlayModel.nameOf(children[children.length - 1].id, byId)}`, testId: 'inspector-add-child-after-button', target: { of: 'page' },
    });
    return [
      { point: start, place: 'free', at: { x: first.x, y: Math.max(0, first.y - TAG_HEIGHT) }, words: CanvasOverlayModel.capitalized(start.title), side: 'start' },
      { point: end, place: 'free', at: { x: last.x, y: last.y + last.height }, words: CanvasOverlayModel.capitalized(end.title), side: 'end' },
    ];
  }

  private static siblingGhosts(options: {
    readonly doc: IPageDoc;
    readonly selectedId: string;
    readonly liveSlots: readonly ISlotBox[];
    readonly byId: ReadonlyMap<string, INodeBox>;
  }): IGhost[] {
    const { doc, selectedId, liveSlots, byId } = options;
    const parent = CanvasOverlayModel.parentOfNode(doc, selectedId);
    const box = byId.get(selectedId);
    if (!parent || !box) return [];
    const slotName = PageTreeOps.findNode(doc, selectedId)?.slot ?? DEFAULT_SLOT;
    const siblings = (parent.children ?? []).filter((child) => (child.slot ?? DEFAULT_SLOT) === slotName);
    const index = siblings.findIndex((child) => child.id === selectedId);
    const declared = liveSlots.find((s) => s.ownerId === parent.id && s.slot === slotName);
    if (index < 0 || (declared && !CanvasOverlayModel.hasRoom(declared))) return [];
    const row = GhostGeometry.axisAmong(siblings.map((child) => byId.get(child.id)), index) === 'row';
    const target: TAddTarget = parent.id === doc.id ? { of: 'page' } : { of: 'container' };
    const name = CanvasOverlayModel.nameOf(selectedId, byId);
    const before = CanvasOverlayModel.pointAt({ parentId: parent.id, slotName, index, title: `add before ${name}`, testId: 'inspector-add-before-button', target });
    const after = CanvasOverlayModel.pointAt({ parentId: parent.id, slotName, index: index + 1, title: `add after ${name}`, testId: 'inspector-add-after-button', target });
    return [
      { point: before, place: row ? 'left' : 'top', at: null, words: row ? CanvasOverlayModel.capitalized(before.title) : 'Add above', side: 'start' },
      { point: after, place: row ? 'right' : 'bottom', at: null, words: row ? CanvasOverlayModel.capitalized(after.title) : 'Add below', side: 'end' },
    ];
  }
}
