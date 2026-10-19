// The STAND-IN in the preview's own copy of the page: where a block of a distribution the project
// disconnected stands, the agent shows a placeholder of its own module instead (ADR-0059). The site
// renders nothing there; the editor shows the author what it leaves out, under the block's very id,
// so the overlay frames it, a click selects it and the tree's ✕ takes it away. The server's editable
// preview does the same to the first render (editorStandIn in @mosetta/server) — this keeps every
// tree the editor sends after it alike. Pure tree surgery, like the landing space.
import type { IBlueprint } from '@mosetta/core';
import { withoutDistributions } from '@mosetta/content/units';
import type { IBlueprintNodeDoc } from '@mosetta/content/units';

/** the page with a stand-in for every block of the `disconnected` distributions, or the very page */
export function withStandIns(page: IBlueprint, disconnected: readonly string[], agentReference: string): IBlueprint {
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
