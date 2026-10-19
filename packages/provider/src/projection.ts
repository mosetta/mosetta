import { ProviderManager } from './manager';
import type { IProvider } from './model';
import { codeSourcesOf, HOST_SOURCE, sourceOf } from './sources';

/**
 * The browser-reachable public-code base of a code source — the host's by default, the app
 * provider's "identity" (shell script links, the actions' `PROVIDER_ORIGIN`): a web connector
 * wins, else the address of any readable one.
 */
export function publicBaseOf(providers: readonly IProvider[], source: string = codeSourcesOf(providers)[0] ?? HOST_SOURCE): string {
  const own = providers.filter((p) => sourceOf(p) === source);
  const web = own.find((p) => p.store === 'public-code' && p.connector.transport === 'web');
  if (web?.connector.transport === 'web') return web.connector.url;
  return new ProviderManager(own).pick('public-code', 'get')?.urlFor('') ?? '';
}
