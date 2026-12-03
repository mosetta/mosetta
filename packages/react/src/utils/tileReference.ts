// The canonical reference encoding, in one place: the parser (a blueprint ref string -> its parts)
// and the composer (parts or ref -> the deterministic valid CSS scope class).
import type { ITileReference } from '@mosetta/core';
import { cssScopeClass, parseBlueprintRef } from '@mosetta/core/naming';
import type { TTileFacet } from '@mosetta/core/naming';
import { ReactBindingError } from '../errors';

export function parseReference(reference: string): ITileReference {
  const parsed = parseBlueprintRef(reference);

  if (!parsed) {
    throw new ReactBindingError({
      appErrorType: 'REACT_INVALID_TILE_REFERENCE',
      message: `Invalid module reference: ${reference}`,
      details: { reference },
    });
  }

  return {
    namespace: parsed.pkg,
    name: parsed.tile,
    version: parsed.version,
    type: parsed.facet,
  };
}

/**
 * The CSS class a module's own CSS is scoped by — the one the renderer's scope host carries.
 *
 * Needed by any module that renders part of itself OUTSIDE its own subtree: a portal (an overlay,
 * a popover, anything that must escape a scrolling panel) lands somewhere else in the document,
 * where `.<scope> .thing` no longer matches and the markup arrives with no styles at all.
 * Wrap what the portal renders in an element carrying this, and the module's CSS applies again.
 */
export function tileScopeClass(reference: ITileReference | string): string {
  if (typeof reference === 'string') {
    return cssScopeClass(reference);
  }
  return cssScopeClass({
    pkg: reference.namespace,
    version: reference.version,
    tile: reference.name,
    facet: reference.type as TTileFacet,
  });
}
