import type { IBlueprint } from '@mosetta/core';
import { isRightToLeft } from '@mosetta/core/internal';
import type { IMosaicEnvelope } from '../bootstrapCatalog';
import type { IHeadWriter } from './headWriter';

/** What a page's document carries beyond its tree, as the server answers DOCUMENT_QUERY_PARAM. */
export interface IPageDocument extends IBlueprint, Pick<IMosaicEnvelope, 'variants' | 'catalog'> {
  readonly meta?: { readonly title?: string; readonly description?: string } & Record<string, unknown>;
  readonly hostBase?: string;
  readonly settings?: { readonly versions?: unknown } & Record<string, unknown>;
  readonly head?: readonly IHeadTagOfDocument[];
}

export interface IHeadTagOfDocument {
  readonly key: string;
  readonly tag: string;
  readonly attributes: Record<string, string>;
}

export interface IDocumentWords {
  readonly title?: string;
  readonly description?: string;
  readonly lang?: string;
  readonly rtl: boolean;
}

/** The browser as the router sees it — a seam, so the router's logic is tested without one. */
export interface IRouterHost {
  href(): string;
  origin(): string;
  pushState(state: unknown, url: string): void;
  replaceState(state: unknown, url: string): void;
  state(): unknown;
  back(): void;
  onPopState(listener: (state: unknown) => void): () => void;
  /** The page's document at this address, or null when the answer is not one (a 404, a sign-in, html). */
  fetchDocument(url: string): Promise<IPageDocument | null>;
  /** A full document load. */
  assign(url: string): void;
  scrollTo(x: number, y: number): void;
  scrollPosition(): { x: number; y: number };
  /** Scroll to the element the hash names; false when there is none. */
  scrollToHash(hash: string): boolean;
  /** The document's own words: title, description, the language of the html element. */
  describe(words: IDocumentWords): void;
}

/** Head keys written per NODE — swept when the node is gone with its page. */
const NODE_KEYED_HEAD = /^(styler|theme|theme-fonts):(.+)$/;
const SEO_HEAD_PREFIX = 'seo:';

/** Collect every node id of a blueprint tree. */
function collectNodeIds(page: IBlueprint): Set<string> {
  const ids = new Set<string>();
  const walk = (node: IBlueprint): void => {
    if (node.id) ids.add(node.id);
    for (const child of node.children ?? []) walk(child as IBlueprint);
  };
  walk(page);
  return ids;
}

/**
 * Synchronizes document head metadata and protocol tags on client-side navigation,
 * sweeping stale SEO and per-node tags left behind by the previous page.
 */
export class RouterHeadSync {
  constructor(
    private readonly host: IRouterHost,
    private readonly head: IHeadWriter,
  ) {}

  sync(next: IPageDocument): void {
    const lang = next.route?.lang ?? next.route?.addressing?.defaultLanguage;
    this.host.describe({
      title: next.meta?.title,
      description: next.meta?.description,
      lang,
      rtl: isRightToLeft(lang),
    });
    const keep = this.writeDocumentTags(next.head ?? []);
    this.sweepStaleKeys(keep, collectNodeIds(next));
  }

  private writeDocumentTags(tags: readonly IHeadTagOfDocument[]): Set<string> {
    const keep = new Set<string>();
    for (const tag of tags) {
      keep.add(tag.key);
      this.head.addToHead(tag.key, tag.tag, tag.attributes);
    }
    return keep;
  }

  private sweepStaleKeys(keep: Set<string>, activeIds: Set<string>): void {
    for (const key of this.head.headKeys?.() ?? []) {
      if (key.startsWith(SEO_HEAD_PREFIX) && !keep.has(key)) {
        this.head.removeFromHead?.(key);
        continue;
      }
      const node = NODE_KEYED_HEAD.exec(key);
      if (node && !activeIds.has(node[2])) {
        this.head.removeFromHead?.(key);
      }
    }
  }
}

function describeBrowserDocument({ title, description, lang, rtl }: IDocumentWords): void {
  if (title !== undefined) document.title = title;
  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="description"]');
  if (description) {
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'description';
      document.head.appendChild(meta);
    }
    meta.content = description;
  } else {
    meta?.remove();
  }
  if (lang) document.documentElement.lang = lang;
  if (rtl) document.documentElement.dir = 'rtl';
  else document.documentElement.removeAttribute('dir');
}

function scrollToElementHash(hash: string): boolean {
  const id = decodeURIComponent(hash.replace(/^#/, ''));
  const el = id ? document.getElementById(id) : null;
  if (!el) return false;
  el.scrollIntoView();
  return true;
}

/** The browser behind the client router. */
export function browserRouterHost(): IRouterHost {
  return {
    href: () => window.location.href,
    origin: () => window.location.origin,
    pushState: (state, url) => window.history.pushState(state, '', url),
    replaceState: (state, url) => window.history.replaceState(state, '', url),
    state: (): unknown => window.history.state as unknown,
    back: () => window.history.back(),
    onPopState: (listener) => {
      const handler = (event: PopStateEvent): void => listener(event.state);
      window.addEventListener('popstate', handler);
      return () => window.removeEventListener('popstate', handler);
    },
    fetchDocument: async (url) => {
      const response = await fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
      if (!response.ok || !(response.headers.get('content-type') ?? '').includes('application/json')) return null;
      return response.json() as Promise<IPageDocument>;
    },
    assign: (url) => window.location.assign(url),
    scrollTo: (x, y) => window.scrollTo(x, y),
    scrollPosition: () => ({ x: window.scrollX, y: window.scrollY }),
    scrollToHash: scrollToElementHash,
    describe: describeBrowserDocument,
  };
}
