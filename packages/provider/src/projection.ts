import { ProviderManager } from './manager';
import type { IProvider } from './model';

/**
 * The browser-reachable public-code base — the app provider's "identity" (shell script links,
 * the actions' `PROVIDER_ORIGIN`): a web connector wins, else the address of any readable one.
 */
export function publicBaseOf(providers: readonly IProvider[]): string {
  const web = providers.find((p) => p.store === 'public-code' && p.connector.transport === 'web');
  if (web?.connector.transport === 'web') return web.connector.url;
  return new ProviderManager(providers).pick('public-code', 'get')?.urlFor('') ?? '';
}
