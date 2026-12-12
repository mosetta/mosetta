// DOM hit-testing, layout measurement, and live tree merging for PreviewAgent.
// Kept separate from PreviewAgent's transport and event-loop lifecycle.
import { NODE_ID_ATTRIBUTE, NODE_REF_ATTRIBUTE, previewSlots, SLOT_ATTRIBUTE, slotKey } from '@mosetta/react/internal';
import type { IBlueprint, IBlueprintNode } from '@mosetta/core';
import { formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import { isOutletReference, UnitExpander, unitOwnerOf } from '@mosetta/content/units';
import type { IBlueprintNodeDoc } from '@mosetta/content/units';
import { STAND_IN_ATTRIBUTE } from './previewBridgeCommon';
import type { INodeBox, ISlotBox } from './previewBridgeCommon';

function canonicalTileRef(reference: string): string {
  const parsed = parseBlueprintRef(reference);
  return parsed ? formatTileId(parsed) : reference;
}

export const NODE_SELECTOR = `[${NODE_ID_ATTRIBUTE}]`;

export interface IMeasuredGeometry {
  readonly boxes: readonly INodeBox[];
  readonly units: readonly string[];
  readonly parts: readonly INodeBox[];
  readonly slots: readonly ISlotBox[];
  readonly slotContainers: ReadonlySet<Element>;
}

// A block of an expanded prefab carries `<prefabNode>/<inner>` as its id: to the editor it IS
// the prefab node — hovering or picking the prefab's blocks addresses the prefab, never its insides.
const ownerOf = (id: string): string => unitOwnerOf(id) ?? id;
const referenceOf = (element: Element): string => element.getAttribute(NODE_REF_ATTRIBUTE) ?? element.className.trim();

/** Measures rendered tile geometry and hit-tests DOM targets inside a preview realm. */
export class PreviewDomInspector {
  private readonly range: Range;

  constructor(
    private readonly win: Window,
    private readonly doc: Document,
  ) {
    this.range = doc.createRange();
  }

  asElement(target: EventTarget | null): Element | null {
    const ElementCtor = (this.win as unknown as { Element?: typeof Element }).Element ?? Element;
    return target instanceof ElementCtor ? target : null;
  }

  nodeIdOf(target: EventTarget | null): string | null {
    const host = this.asElement(target)?.closest(NODE_SELECTOR) ?? null;
    const id = host?.getAttribute(NODE_ID_ATTRIBUTE) ?? null;
    return id === null ? null : ownerOf(id);
  }

  /**
   * Expanded `<prefabNode>/<block>` id under the pointer (for read-only inspection), or null over
   * a page's own block. A prefab's outlet belongs to the page, so lookup walks past it.
   */
  partOf(target: EventTarget | null): string | null {
    let host = this.asElement(target)?.closest(NODE_SELECTOR) ?? null;
    while (host) {
      const id = host.getAttribute(NODE_ID_ATTRIBUTE) ?? '';
      if (unitOwnerOf(id) === null) return null;
      if (!isOutletReference(referenceOf(host))) return id;
      host = host.parentElement?.closest(NODE_SELECTOR) ?? null;
    }
    return null;
  }

  revealNode(nodeId: string): void {
    // Scanned rather than queried by attribute selector: node ids come from a content document and
    // may contain characters that would need CSS escaping.
    for (const element of this.doc.querySelectorAll(NODE_SELECTOR)) {
      if (element.getAttribute(NODE_ID_ATTRIBUTE) !== nodeId) continue;
      element.firstElementChild?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      break;
    }
  }

  measure(): IMeasuredGeometry {
    const boxes: INodeBox[] = [];
    const unions = new Map<string, INodeBox>();
    const units = new Set<string>();
    const parts: INodeBox[] = [];
    for (const element of this.doc.querySelectorAll(NODE_SELECTOR)) {
      this.collectNodeMeasurement(element, { boxes, unions, units, parts });
    }
    boxes.push(...unions.values());
    const { slots, slotContainers } = this.measureSlots();
    return { boxes, units: [...units], parts, slots, slotContainers };
  }

  private collectNodeMeasurement(
    element: Element,
    acc: { boxes: INodeBox[]; unions: Map<string, INodeBox>; units: Set<string>; parts: INodeBox[] },
  ): void {
    const shownOwner = unitOwnerOf(element.getAttribute(NODE_ID_ATTRIBUTE) ?? '');
    if (shownOwner !== null) acc.units.add(shownOwner);
    const box = this.boxOf(element);
    if (!box) return;
    const owner = unitOwnerOf(box.id);
    if (owner === null) {
      acc.boxes.push(box);
      return;
    }
    if (!isOutletReference(referenceOf(element))) acc.parts.push(box);
    acc.unions.set(owner, PreviewDomInspector.mergeUnion(acc.unions.get(owner), owner, box));
  }

  private static mergeUnion(known: INodeBox | undefined, owner: string, box: INodeBox): INodeBox {
    if (!known) return { ...box, id: owner, reference: 'prefab' };
    const right = Math.max(known.x + known.width, box.x + box.width);
    const bottom = Math.max(known.y + known.height, box.y + box.height);
    const x = Math.min(known.x, box.x);
    const y = Math.min(known.y, box.y);
    return { ...known, x, y, width: right - x, height: bottom - y, depth: Math.min(known.depth, box.depth) };
  }

  private depthOf(element: Element): number {
    let depth = 0;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (parent.hasAttribute(NODE_ID_ATTRIBUTE)) depth++;
    }
    return depth;
  }

  /**
   * Measures where a node's contents landed. The scope host is `display: contents`, so the union
   * of its contents is measured first; an element producing its own box falls back to its rect.
   */
  private boxOf(element: Element): INodeBox | null {
    const id = element.getAttribute(NODE_ID_ATTRIBUTE);
    if (!id) return null;
    this.range.selectNodeContents(element);
    let rect = this.range.getBoundingClientRect();
    if (!rect.width && !rect.height) rect = element.getBoundingClientRect();
    if (!rect.width && !rect.height) return null;
    return {
      id,
      reference: element.firstElementChild?.getAttribute(STAND_IN_ATTRIBUTE) ?? referenceOf(element),
      depth: this.depthOf(element),
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    };
  }

  private measureSlots(): { slots: ISlotBox[]; slotContainers: Set<Element> } {
    const markers = new Map<string, Element>();
    for (const element of this.doc.querySelectorAll(`[${SLOT_ATTRIBUTE}]`)) {
      const key = element.getAttribute(SLOT_ATTRIBUTE);
      if (key !== null) markers.set(key, element);
    }
    const slots: ISlotBox[] = [];
    const slotContainers = new Set<Element>();
    for (const raw of previewSlots.list()) {
      const marker = markers.get(slotKey(raw.ownerId, raw.slot));
      if (!marker) continue;
      const declaration = this.resolveSlotDeclaration(raw, marker);
      if (!declaration) continue;
      if (marker.parentElement) slotContainers.add(marker.parentElement);
      const point = marker.getBoundingClientRect();
      const parent = marker.parentElement?.getBoundingClientRect();
      slots.push({
        ...declaration,
        x: point.x,
        y: point.y,
        area: parent ? { x: parent.x, y: parent.y, width: parent.width, height: parent.height } : null,
      });
    }
    return { slots, slotContainers };
  }

  private resolveSlotDeclaration(
    raw: ReturnType<typeof previewSlots.list>[number],
    marker: Element,
  ): ReturnType<typeof previewSlots.list>[number] | null {
    const owner = unitOwnerOf(raw.ownerId);
    if (owner === null) return raw;
    const host = marker.closest(NODE_SELECTOR);
    if (!host || !isOutletReference(referenceOf(host))) return null;
    return { ...raw, ownerId: owner };
  }

  /**
   * Merges an incoming live editor tree with the realm's current boot envelope and agent node,
   * preserving expanded prefabs already rendered in the preview realm.
   */
  static withAgentNode(current: IBlueprint, next: IBlueprint, agentReference: string): IBlueprint {
    const arriving = new Set((next.children ?? []).map((child) => child.id));
    const expected = canonicalTileRef(agentReference);
    const mine = (current.children ?? []).filter(
      (child) => (child.reference === agentReference || canonicalTileRef(child.reference) === expected) && !arriving.has(child.id),
    );
    const children: IBlueprintNode[] = mine.length ? [...(next.children ?? []), ...mine] : (next.children ?? []);
    const merged = { ...current, ...next, children } as unknown as IBlueprintNodeDoc;
    return UnitExpander.expandFrom(current, merged) as unknown as IBlueprint;
  }
}
