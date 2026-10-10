// WHICH QUERY PARAMETERS A PAGE DOES NOT SEE. A live page is kept at the edge under its address,
// query included — so every marketing tag a link carries (`?utm_source=tg`, `?fbclid=…`) would
// render the same page anew and keep one more copy of it. The parameters named here are taken off
// the address before anything else happens: the edge key AND the render go without them (the
// render must, or a copy kept for one visitor's tags would be served to another's). Scripts in the
// browser still read them from the address bar — only the server never sees them.
//
// The list is the project's content config (`config.json`: `cache.ignoreQuery`); without one the
// defaults below apply, an empty list keeps every parameter. An entry is a parameter name or a
// prefix ending in `*` (`utm_*`).

/** the tags of the common ad and mail networks: never meant for the page, always on its links */
export const DEFAULT_IGNORED_QUERY: readonly string[] = [
  'utm_*',
  'gclid', 'gbraid', 'wbraid', 'dclid',
  'fbclid', 'msclkid', 'ttclid', 'twclid', 'igshid',
  'yclid', 'ysclid', '_openstat',
  'mc_cid', 'mc_eid',
];

const ENTRY_RE = /^[A-Za-z0-9_.~-]+\*?$/;

/** the content config's ignore list, validated: absent or malformed → the defaults; listed → exactly that */
export function ignoredQueryOf(config: unknown): readonly string[] {
  const cache = (config as { cache?: { ignoreQuery?: unknown } } | null)?.cache;
  if (!Array.isArray(cache?.ignoreQuery)) return DEFAULT_IGNORED_QUERY;
  return cache.ignoreQuery.filter((entry): entry is string => typeof entry === 'string' && ENTRY_RE.test(entry));
}

/** a parameter the list names: by its whole name, or by a prefix entry (`utm_*`) */
export function isIgnoredQuery(name: string, ignored: readonly string[]): boolean {
  return ignored.some((entry) => (entry.endsWith('*') ? name.startsWith(entry.slice(0, -1)) : name === entry));
}
