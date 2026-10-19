// Which blocks bring a control to the canvas tools (providerChrome.tsx). A provider's control sets
// the editor's view of that provider, kept by its ADDRESS (`i18n`, or `#prices` for one addressed
// by id) — not by node: the i18n of a page and the one of its frame prefab are edited in one
// language, and two controls of it would only move together. So one per address, the first in the
// tree's order; a block that is no provider (a theme) brings its own.
import { providerAddressOf } from '@mosetta/runtime/client';
import type { IRefProviderDeclaration } from '@mosetta/runtime/client';

export interface IChromeNode {
  readonly id: string;
  readonly reference: string;
  readonly settings: Record<string, unknown>;
}

export interface IChromeDeclarations {
  readonly provides?: IRefProviderDeclaration;
  readonly editorChrome?: boolean;
}

export function chromeNodes(
  nodes: readonly IChromeNode[],
  declarationsOf: (reference: string) => IChromeDeclarations | null | undefined,
  hasEditor: (reference: string) => boolean,
): IChromeNode[] {
  const addresses = new Set<string>();
  return nodes.filter((node) => {
    const declared = declarationsOf(node.reference);
    if (!(declared?.provides || declared?.editorChrome) || !hasEditor(node.reference)) return false;
    if (!declared.provides) return true;
    const address = providerAddressOf(declared.provides, node.id);
    if (addresses.has(address)) return false;
    addresses.add(address);
    return true;
  });
}
