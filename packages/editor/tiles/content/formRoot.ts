// Which root mounts a block's editor facet: the block's own library ships a root → it renders
// its own blocks and their forms (a form written in another binding is shown by that binding);
// otherwise the editor's own page root does. Shared by every host of editor facets — the settings
// panel's form and a provider's chrome in the canvas corner.
import { compareVersions, versionOfReference } from '@mosetta/content';
import type { ICatalogEntry } from '@mosetta/content';
import type { ITileReference } from '@mosetta/core';
import { formatBlueprintRef, formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';

const namespaceOf = (reference: string) => parseBlueprintRef(reference)?.pkg ?? '';

export function editorFacetRef(reference: string): string {
  const parsed = parseBlueprintRef(reference);
  return parsed ? formatTileId({ ...parsed, facet: 'editor' }) : reference;
}

export function formRootOf(components: readonly ICatalogEntry[], blockReference: string, editor: ITileReference): string {
  const version = versionOfReference(blockReference);
  const library = version === null ? undefined : components.find((c) => c.isRoot
    && c.reference.namespace === namespaceOf(blockReference)
    && compareVersions(c.reference.version, version) === 0)?.id;
  return library ?? formatBlueprintRef({ pkg: editor.namespace, version: editor.version, tile: 'page' });
}
