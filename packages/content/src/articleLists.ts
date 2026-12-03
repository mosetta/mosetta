// An ARTICLE LIST is a block whose data the server supplies: the page's tree names the block
// with a route prefix, and before a render the strategy fills its `entries` from the route table
// and the pages' own meta — no request from the browser, nothing the client has to fetch through
// a foreign proxy. The block itself only renders what it was given. A blog-kit thing by origin,
// a generic "settings enriched on the server" seam by shape.
import { parseBlueprintRef } from '@mosetta/core/naming';
import type { IBlueprintNodeDoc, IPageMeta } from './model';

export type { IPageMeta } from './model';
import { textDigest, UNIT_ID_SEPARATOR } from './units';

/** the block any distribution ships under this name receives entries */
export const isArticleListReference = (reference: string): boolean => {
  const parsed = parseBlueprintRef(reference);
  return parsed !== null && parsed.facet === 'component' && (parsed.tile === 'articleList' || parsed.tile.endsWith('/articleList'));
};

/** pages under this prefix are never articles (layouts) */
export const LAYOUTS_PREFIX = '/_layouts/';

export interface IArticleEntry {
  readonly pattern: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly image: string;
  readonly date: string;
  readonly category: string;
  /** the title and description in the project's other languages — the block shows the reader's */
  readonly i18n?: IPageMeta['i18n'];
}

export interface IArticleSource {
  routes(): Promise<readonly { pattern: string; name: string; rev: number }[]>;
  meta(name: string, rev: number): Promise<IPageMeta | null>;
}

// the block filters by the reader's category and caps at render; the server hands it everything
// under the prefix up to this bound
const MAX_ENTRIES = 500;

/** the entries a list with these settings may show: under the prefix, newest first */
export async function articleEntries(settings: Record<string, unknown> | undefined, source: IArticleSource): Promise<IArticleEntry[]> {
  // the prefix is a FOLDER: `/blog/` holds the articles, `/blog` itself is the index and is not one
  const raw = typeof settings?.prefix === 'string' && settings.prefix.startsWith('/') ? settings.prefix : '/';
  const prefix = raw.endsWith('/') ? raw : `${raw}/`;
  const routes = (await source.routes())
    .filter((r) => r.pattern.startsWith(prefix) && !r.pattern.startsWith(LAYOUTS_PREFIX));
  // the metas are read side by side — a revision's is immutable, a source may keep it
  const metas = await Promise.all(routes.map((route) => source.meta(route.name, route.rev)));
  const entries: IArticleEntry[] = [];
  for (const [i, route] of routes.entries()) {
    const meta = metas[i] ?? {};
    entries.push({
      pattern: route.pattern,
      name: route.name,
      title: meta.title ?? route.name,
      description: meta.description ?? '',
      image: meta.image ?? '',
      date: meta.date ?? '',
      category: meta.category ?? '',
      ...(meta.i18n && typeof meta.i18n === 'object' && Object.keys(meta.i18n).length ? { i18n: meta.i18n } : {}),
    });
  }
  entries.sort((a, b) => (a.date === b.date ? a.title.localeCompare(b.title) : b.date.localeCompare(a.date)));
  return entries.slice(0, MAX_ENTRIES);
}

/** every article-list block in the tree gets its entries — the page's own blocks and a layout's chrome alike */
export async function enrichArticleLists(doc: IBlueprintNodeDoc, source: IArticleSource): Promise<IBlueprintNodeDoc> {
  const walk = async (node: IBlueprintNodeDoc): Promise<IBlueprintNodeDoc> => {
    const children = await Promise.all((node.children ?? []).map(walk));
    if (!isArticleListReference(node.reference)) return { ...node, children };
    return { ...node, children, settings: { ...(node.settings ?? {}), entries: await articleEntries(node.settings, source) } };
  };
  return walk(doc);
}

/**
 * What the tree's article lists were given, as a cache-key suffix (`~l<digest>`), '' without a
 * list: a render keyed by its page's revision alone would keep showing yesterday's articles.
 */
export function articleListsCacheSuffix(doc: IBlueprintNodeDoc): string {
  const given: unknown[] = [];
  const walk = (node: IBlueprintNodeDoc) => {
    if (isArticleListReference(node.reference)) given.push(node.settings?.entries ?? []);
    for (const child of node.children ?? []) walk(child);
  };
  walk(doc);
  return given.length ? `~l${textDigest(JSON.stringify(given)).toString(36)}` : '';
}

// keeps the separator import honest: entries never carry chrome ids, but a list inside a layout
// is addressed through one — the block reads settings, not ids, so nothing here depends on it
void UNIT_ID_SEPARATOR;
