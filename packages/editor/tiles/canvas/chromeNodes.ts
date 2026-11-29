// Selects standing provider/chrome controls from a document's nodes, deduplicated by provider address.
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

/** Selects nodes that contribute standing controls to the canvas toolbar. */
export class ChromeNodeSelector {
  static select(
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
}

/** @deprecated Use ChromeNodeSelector.select(...) instead. */
export function chromeNodes(
  nodes: readonly IChromeNode[],
  declarationsOf: (reference: string) => IChromeDeclarations | null | undefined,
  hasEditor: (reference: string) => boolean,
): IChromeNode[] {
  return ChromeNodeSelector.select(nodes, declarationsOf, hasEditor);
}
