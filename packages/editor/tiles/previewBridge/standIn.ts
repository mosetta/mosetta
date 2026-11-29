// The STAND-IN in the preview's own copy of the page: where a block of a distribution the project
// disconnected stands, the agent shows a placeholder of its own module instead.
import type { IBlueprint } from '@mosetta/core';
import { withoutDistributions } from '@mosetta/content/units';
import type { IBlueprintNodeDoc } from '@mosetta/content/units';

/** Replaces blocks from disconnected tile palettes with preview stand-in placeholders. */
export class PreviewStandInTree {
  static withStandIns(page: IBlueprint, disconnected: readonly string[], agentReference: string): IBlueprint {
    if (!disconnected.length) return page;
    return withoutDistributions(page as unknown as IBlueprintNodeDoc, disconnected, (node) => ({
      id: node.id,
      reference: agentReference,
      ...(node.slot !== undefined ? { slot: node.slot } : {}),
      settings: { standIn: node.reference },
      children: [],
      ssr: false,
    })) as unknown as IBlueprint;
  }
}

/** @deprecated Use PreviewStandInTree.withStandIns(...) instead. */
export function withStandIns(page: IBlueprint, disconnected: readonly string[], agentReference: string): IBlueprint {
  return PreviewStandInTree.withStandIns(page, disconnected, agentReference);
}
