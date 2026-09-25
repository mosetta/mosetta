// Which root mounts a block's editor facet: the block's own library ships a root → it renders
// its own blocks and their forms (a form written in another binding is shown by that binding);
// otherwise the editor's own page root does. Shared by every host of editor facets — the settings
// panel's form and a provider's chrome in the canvas corner.
import type { ICatalogEntry } from '@distrojs/content';
import type { IModuleReference } from '@distrojs/core';

const namespaceOf = (reference: string) => /^_ns_(.+?)_t_/.exec(reference)?.[1] ?? '';
const versionOf = (reference: string) => /_v_(.+)$/.exec(reference)?.[1] ?? '';

export function formRootOf(components: readonly ICatalogEntry[], blockReference: string, editor: IModuleReference): string {
  const library = components.find((c) => c.isRoot
    && c.reference.namespace === namespaceOf(blockReference)
    && c.reference.version === versionOf(blockReference))?.id;
  return library ?? `_ns_${editor.namespace}_t_component_n_page_v_${editor.version}`;
}
