// CODE SOURCES (ADR-0070): a site's code may come from several sources — the platform's, a
// project's distributions, another vendor's — each a public store (what browsers load) and a
// private one (what only servers run), under one key. The first is the HOST: the page's root and
// the editor come from it, and a store that names no source is its.
import type { IProvider } from './model';

/** the key of the source a code store that names none belongs to */
export const HOST_SOURCE = 'host';

/** the source a store belongs to */
export const sourceOf = (provider: IProvider): string => provider.source ?? HOST_SOURCE;

/** the code sources of a provider list, in their order: the first is the host */
export function codeSourcesOf(providers: readonly IProvider[]): string[] {
  const keys: string[] = [];
  for (const p of providers) {
    if ((p.store === 'public-code' || p.store === 'private-code') && !keys.includes(sourceOf(p))) keys.push(sourceOf(p));
  }
  return keys;
}
