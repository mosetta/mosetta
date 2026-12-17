import type { IVariantSlotSwitch } from '@mosetta/core';
import { canonicalCatalogId } from './bootstrapShared';

export type TPageVariants = Readonly<Record<string, string>>;
type TSwitchCatalog = Readonly<Record<string, { readonly variantSlotSwitch?: IVariantSlotSwitch }>>;

interface INode {
  readonly reference?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly slot?: string;
  readonly children?: readonly INode[];
}

function slotOf(child: INode): string {
  return child.slot ?? 'default';
}

function selectedSlot(node: INode, descriptor: IVariantSlotSwitch, variants: TPageVariants): string {
  const id = node.settings?.[descriptor.settingKey];
  const branch = typeof id === 'string' ? variants[id] : undefined;
  const children = node.children!;
  if (branch && children.some((child) => slotOf(child) === branch)) return branch;
  const fallback = descriptor.defaultBranchKey && node.settings?.[descriptor.defaultBranchKey];
  if (typeof fallback === 'string' && fallback) return fallback;
  return children.some((child) => slotOf(child) === 'default') ? 'default' : slotOf(children[0]);
}

/**
 * Refuse other slots before walking their subtrees, including lazy modules, scripts and extensions.
 * Keep the original slot names and every child of the chosen slot. Only changed paths are copied:
 * a site's expanded blueprint is shared by requests with different assignments.
 */
export function withVariantSlots<T>(page: T, catalog: TSwitchCatalog, variants: TPageVariants): T {
  function visit(node: INode): INode {
    if (!node.children?.length) return node;
    const descriptor = node.reference && catalog[canonicalCatalogId(node.reference)]?.variantSlotSwitch;
    const branch = descriptor ? selectedSlot(node, descriptor, variants) : undefined;
    const children: INode[] = [];
    let changed = false;
    for (const child of node.children) {
      if (branch !== undefined && slotOf(child) !== branch) continue;
      const next = visit(child);
      if (next !== child) changed = true;
      children.push(next);
    }
    return changed || children.length !== node.children.length ? { ...node, children } : node;
  }
  return visit(page as INode) as T;
}

/** A server-pruned envelope is already correct. Also handle full trees from a client-only host. */
export function variantEnvelope<T extends { readonly catalog?: TSwitchCatalog; readonly variants?: TPageVariants }>(page: T): T {
  return page.catalog ? withVariantSlots(page, page.catalog, page.variants ?? {}) : page;
}
