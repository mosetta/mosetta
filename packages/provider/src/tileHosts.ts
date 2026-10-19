// TILE HOSTS: a site's tiles may come from several hosts — the platform's, a project's own tile
// palettes, another vendor's — each a public store (what browsers load) and a private one (what
// only the factory runs), under one key. The first is the PRIMARY tile host: the root tile and the
// editor come from it, and a store connector that names no tile host is its.
import type { IStoreConnector } from './model';

/** the key of the tile host a code store that names none belongs to */
export const PRIMARY_TILE_HOST = 'host';

/** the tile host a store connector leads to (`source` on the wire) */
export const tileHostOf = (connector: IStoreConnector): string => connector.source ?? PRIMARY_TILE_HOST;

/** the tile hosts of a list of store connectors, in their order: the first is the primary */
export function tileHostsOf(connectors: readonly IStoreConnector[]): string[] {
  const keys: string[] = [];
  for (const p of connectors) {
    if ((p.store === 'public-code' || p.store === 'private-code') && !keys.includes(tileHostOf(p))) keys.push(tileHostOf(p));
  }
  return keys;
}
