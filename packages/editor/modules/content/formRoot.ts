// Which root mounts a block's editor facet: the block's own library ships a root → it renders
// its own blocks and their forms (a form written in another binding is shown by that binding);
// otherwise the editor's own page root does. Shared by every host of editor facets — the settings
// panel's form and a provider's chrome in the canvas corner.
import { compareVersions, versionOfReference } from '@mosetta/content';
import type { ICatalogEntry } from '@mosetta/content';
import type { IModuleReference } from '@mosetta/core';

const namespaceOf = (reference: string) => /^_ns_(.+?)_t_/.exec(reference)?.[1] ?? '';

export function formRootOf(components: readonly ICatalogEntry[], blockReference: string, editor: IModuleReference): string {
  // the catalog names a version dotted, an id spells it with underscores: compared as versions
  const version = versionOfReference(blockReference);
  const library = version === null ? undefined : components.find((c) => c.isRoot
    && c.reference.namespace === namespaceOf(blockReference)
    && compareVersions(c.reference.version, version) === 0)?.id;
  return library ?? `_ns_${editor.namespace}_t_component_n_page_v_${editor.version}`;
}
