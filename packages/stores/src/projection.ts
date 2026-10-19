import { StoreConnectors } from './manager';
import type { IStoreConnector } from './model';
import { tileHostsOf, PRIMARY_TILE_HOST, tileHostOf } from './tileHosts';

/**
 * The browser-reachable public base of a tile host — the primary's by default (shell script links,
 * the actions' `PROVIDER_ORIGIN`): a web connector wins, else the address of any readable one.
 */
export function publicBaseOf(connectors: readonly IStoreConnector[], tileHost: string = tileHostsOf(connectors)[0] ?? PRIMARY_TILE_HOST): string {
  const own = connectors.filter((p) => tileHostOf(p) === tileHost);
  const web = own.find((p) => p.store === 'public-code' && p.connector.transport === 'web');
  if (web?.connector.transport === 'web') return web.connector.url;
  return new StoreConnectors(own).pick('public-code', 'get')?.urlFor('') ?? '';
}
