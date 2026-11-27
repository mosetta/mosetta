// createRootRenderer: the ENGINE behind the SSR facet of an app module. Everything here is PROTOCOL:
// which artifacts enter the isolate and how they link (MiniSystem), the head channel's counting,
// preview tokens and the per-request draft, the boot data a shell has to carry, the timeouts and
// the rule that a failed render degrades to the shell rather than to a 500.
//
// What it does NOT do is render. Turning a tree into a stream of html is the BINDING's — element
// factory, suspense semantics, streaming and the root's props are all its dialect, and this file
// names none of them (it used to name all of them, through a react-shaped `runtime` parameter).
// The binding hands over an ISsrBinding: the namespaces it substitutes at link time, and a
// renderShell that gets the shell as DATA and gives back a stream. @mosetta/react/ssr is one.
//
// The SITE isolate (ADR-0052/0053) is composed by the runner with every module the pages of its
// engine use as map siblings (their ids in data.COMPOSED). It matches the address itself, reads
// the published document, imports the siblings it needs (they self-register against the global
// mini-System), links the app's Component through the SAME version-policy resolution the client
// uses, and renders it INTO #root of the shell stream. A page without ssr on its root → the
// degenerate case: the empty-#root shell (the client renders).
// Any server-render failure degrades to the shell too — SSR is an optimization, never a 500.
import { editorStandIn, requestedEditorBridge, withEditorBridge } from '../editorBridge';
import { parsePreviewToken, previewDocPath, previewTargetLabel } from '../previewToken';
import { versionPath } from '@mosetta/content/paths';
import { EMPTY_SITE_MANIFEST, MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest, ISiteManifestConfig } from '@mosetta/content/manifest';
import { DEFAULT_LANGUAGES, languageOfPath, metaInLanguage, parseLanguages } from '@mosetta/content/i18n';
import type { ILanguages } from '@mosetta/content/i18n';
import { matchPattern, parsePattern, PatternRouter } from '../Router';
import { PublishedBlueprintCache, PublishedBlueprints } from '../PagesRepository';
import { CONTENT_GENERATION_HEADER, DEGRADED_HEADER, RECOMPOSE_REFS_HEADER, RECOMPOSED_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import { MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER } from '../factory/shared';
import { DOCUMENT_QUERY_PARAM } from '@mosetta/core';
import type { IRouteMatch } from '@mosetta/core';
import { expandUnits, manifestPrefabLoader, prefabAsPage, prefabLoader, projectNamespaceOf, withoutDistributions } from '@mosetta/content/units';
import { enrichArticleLists } from '@mosetta/content/articleLists';
import { isEndpointDoc } from '@mosetta/content/endpoints';
import type { IPageMeta } from '@mosetta/content/articleLists';
import type { IBlueprintNodeDoc, IPrefabDoc, IUnitRef, IUnitSource } from '@mosetta/content/units';
import { brandOfId } from '../tileHosts';
import { bootUrl, collectBrowserBoot, tileDescriptorsOf, mosaicTileSlice, fullGraphOf } from '../scriptEntries';
import { alignPage } from '../versionAlignment';
import { withOverrides } from '../previewOverride';
import type { TOverrides } from '../previewOverride';
import type { IAlignedPage } from '../versionAlignment';
import { collectSsrRefs, resolveClosure, isCssEntityId, isRuntimeSubstitutedId, ssrFullIdOf } from '../router/closure';
import type { TTileDescriptors } from '../scriptEntries';
import type { IBrowserBoot } from '../scriptEntries';
import type { IBlueprint } from '../types';
import { HeadChannel } from './headChannel';
import { withShippedSettings } from './shipped';
import { GONE_HTML, isIndexable, publicOriginOf, robotsTxt, SEO_CACHE_CONTROL, seoHeadTags, siteIconOf, sitemapXml } from '../seo';
import type { ISitemapPage } from '../seo';
import type { IHeadTag } from '../seo';
import type { IHeadEntry } from './headChannel';
import { createModuleLoader } from '@mosetta/runtime/loader';
import type { IModuleLoader } from '@mosetta/runtime/loader';
import { normalizeSpecifier } from '@mosetta/runtime/naming';
import { parseStoreConnectors, ConnectorHandle } from '@mosetta/stores';

/**
 * What a binding hands the engine. Two things, and neither of them is a component:
 *
 * - `substitutions`: specifier → namespace that client artifacts link against INSTEAD of the
 *   artifact. Every composed version of a substituted package collapses onto one namespace —
 *   singleton-by-runtime — and the artifacts themselves never enter the isolate (see
 *   isRuntimeSubstitutedId).
 * - `renderShell`: the shell as DATA in, a stream of html out. Everything dialect-specific lives
 *   there — how an element is made, how the head boundary waits, how the stream is produced.
 */
export interface ISsrBinding {
  readonly substitutions: Readonly<Record<string, unknown>>;
  renderShell(request: IShellRequest): Promise<ReadableStream>;
}

// The page envelope: the tree PLUS what only the server knows (host base, and whether the app
// was really rendered — a preview or a degraded page carries ssr:true yet arrives with an empty
// #root). The SAME object is stamped into #pageContent AND handed to the server-rendered root.
type TMosaicEnvelope = IBlueprint & { hostBase: string; ssrRendered: boolean };

/** the per-request head channel as the app's props carry it (createAppContainer reads it) */
export interface IShellChannel {
  addToHead(key: string, tag: string, attributes: Record<string, string>, html?: string): void;
  beginAction(): void;
  completeAction(): void;
  shipSettings(nodeId: string, settings: Record<string, unknown>): void;
  readonly requestOrigin: string;
}

export interface IShellRequest {
  /**
   * The tree the server-rendered root gets — FULL settings, exactly as the document holds them.
   * NOT for embedding: #pageContent and the boot scripts are appended by the engine at the end
   * of <body> once the render finished (the shipped envelope — useShippedSettings); a binding
   * renders neither.
   */
  readonly envelope: TMosaicEnvelope;
  readonly preview: boolean;
  /** boot scripts, preload hints and stylesheets — resolved paths, nothing to compute */
  readonly boot: IBrowserBoot;
  /** the linked ROOT module to render into #root; null → the empty shell (the client renders) */
  readonly app: { Component: unknown } | null;
  /** what the root's props must carry so head writes and action counting reach the channel */
  readonly channel: IShellChannel;
  /** resolves when the body settled — the binding decides how to hold the head until then */
  waitHead(): Promise<void>;
  /** the tags collected by then; call after waitHead resolves */
  headTags(): ReadonlyArray<[string, IHeadEntry]>;
  /** the render timeout, already armed by the engine */
  readonly signal: AbortSignal;
}

// snapshot of a code source at composition time: its key (none — the host), base, catalog entities
export interface ITileHostSnapshot {
  readonly key?: string;
  readonly publicBase?: string;
  readonly modules?: readonly unknown[];
}

/** how much a site isolate keeps of built pages, by their documents' JSON size */
const SITE_PAGES_BUDGET_BYTES = 8 * 1024 * 1024;

/** a catalog module the runner composes beside the code: `<name>.js` exporting the entities */
const CATALOG_MODULE_RE = /^[A-Za-z0-9_.-]+\.js$/;

export interface ISiteLineEnv {
  // composition inputs: the code and the catalog snapshot come from the runner's instruction.
  // PAGE — a document handed in directly (tests, direct calls); the site reads its own.
  readonly PROVIDERS?: readonly ITileHostSnapshot[];
  /**
   * The catalog snapshot as a MODULE beside the code (its name, `catalog.js`) instead of the
   * providers' `modules`: a Dynamic Worker's env is capped at 1 MiB, and a catalog of a few
   * thousand entities is more than that — for every site of the platform at once.
   */
  readonly CATALOG_MODULE?: string;
  readonly PAGE?: IBlueprint;
  // the SITE's preview of a draft: the doc is read PER REQUEST by the previewToken (WYSIWYG)
  readonly PREVIEW?: boolean;
  /** the project's languages — the request's language is its first path segment when it names one */
  readonly LANGUAGES?: ILanguages;
  // the preview's content provider: the read key is propagated — the draft is re-read by a
  // SIGNED handle at the source key; the entry's shape is validated (composition data)
  readonly CONTENT_PROVIDER?: unknown;
  /** THE SITE (ADR-0052): this isolate renders every live page of the project, reading content itself */
  readonly SITE?: boolean;
  /**
   * The distributions the project DISCONNECTED (ADR-0059): their blocks leave every page before it
   * renders — the browser gets the pruned document too, and never asks for them.
   */
  readonly DISABLED_NAMESPACES?: readonly string[];
  /** a look with overrides (ADR-0076): blocks `<namespace>/<name>` led to their drafts' versions */
  readonly OVERRIDES?: TOverrides;
  /** the look's rules, as the page's blocks call their actions with them (their origin) */
  readonly LOOK?: string;
  /** the module ids composed into this isolate (the runner's word) — what a page lacks is asked for */
  readonly COMPOSED?: readonly string[];
  /** the ssr facet this site is composed with: a page of another root's facet is handed over */
  readonly SITE_ENGINE?: string;
}

export interface IRootRenderer {
  fetch(request: Request, env?: ISiteLineEnv): Promise<Response>;
}

// the ILoadedTile shape the client's useTile consumes (module or error — never throws on load)
interface IHeldModule {
  reference: string;
  module?: unknown;
  error?: Error;
}

interface ILinkedClosure {
  app: { Component: unknown } | null;
}

const withSlash = (u: string): string => (u && !u.endsWith('/') ? `${u}/` : u);

/** the isolate's catalog, its graph, and where each entity's code lies (ADR-0070) */
interface ILineTileDescriptor {
  readonly catalog: TTileDescriptors;
  readonly graph: ReturnType<typeof fullGraphOf>;
  /** key → base of every code source but the host — the envelope's `providers` */
  readonly tileHostBases: Readonly<Record<string, string>>;
  /**
   * Where the catalog places an entity: the base of its source — the host's for an entry that
   * names none. Undefined for an id the catalog does not know (the resolver co-locates it with its
   * importer).
   */
  readonly baseOf: (id: string) => string | undefined;
  /** the base of a namespace held by another source (its prefabs lie with its code) */
  readonly baseOfNamespace: (namespace: string) => string | undefined;
}

/** the sources of the snapshot past the host, and the entities' bases through them */
function tileHostBasesOf(providers: readonly ITileHostSnapshot[], catalog: TTileDescriptors): Pick<ILineTileDescriptor, 'tileHostBases' | 'baseOf' | 'baseOfNamespace'> {
  const tileHostBases: Record<string, string> = {};
  for (const p of providers.slice(1)) {
    if (typeof p.key === 'string' && typeof p.publicBase === 'string' && !(p.key in tileHostBases)) tileHostBases[p.key] = withSlash(p.publicBase);
  }
  const namespaces = new Map<string, string>();
  for (const entity of Object.values(catalog)) {
    const ns = entity.provider ? brandOfId(entity.id) : null;
    if (ns && ns !== 'package' && !namespaces.has(ns)) namespaces.set(ns, entity.provider!);
  }
  const baseOfKey = (key: string | undefined): string | undefined => (key && Object.hasOwn(tileHostBases, key) ? tileHostBases[key] : undefined);
  const hostBase = withSlash(providers[0]?.publicBase ?? '') || undefined;
  return {
    tileHostBases,
    // the browser's resolver reads the catalog the same way (runtime bootstrap): a package the
    // catalog keeps with the host is linked at the host, whoever imports it — a block of a tile
    // palette is built over the host's packages (`@mosetta/ui`), and beside it the isolate has none
    baseOf: (id) => {
      const entry = catalog[id];
      if (!entry) return undefined;
      return entry.provider ? baseOfKey(entry.provider) : hostBase;
    },
    baseOfNamespace: (ns) => baseOfKey(namespaces.get(ns)),
  };
}

/** the envelope's `providers` table — only when the site has a source past the host */
const providersOf = (tileHostBases: Readonly<Record<string, string>>): { providers?: Readonly<Record<string, string>> } => (Object.keys(tileHostBases).length ? { providers: tileHostBases } : {});

/**
 * A page in a look with overrides carries the look's leads (ADR-0076): a tree that arrives later in
 * the browser — the workbench's live updates of a draft — is led the same way there.
 */
const lookOf = (env: ISiteLineEnv | undefined): { overrides?: TOverrides } => (env?.OVERRIDES && Object.keys(env.OVERRIDES).length ? { overrides: env.OVERRIDES } : {});

/**
 * Where a page's blocks call their actions from, as they tell the host (server-action core:
 * blockOrigin, BLOCK_ORIGIN_HEADER) — the page by its name, or a draft's preview by its token, and
 * the look it is seen in (its rules: a block's action runs from the draft the page shows); the host
 * reads the calling block's settings there itself.
 */
const pageOrigin = (name: string, look?: string): string => new URLSearchParams({ page: name, ...(look ? { look } : {}) }).toString();
const previewOrigin = (token: string, look?: string): string => new URLSearchParams({ preview: token, ...(look ? { look } : {}) }).toString();

const DEP_PREFIX = '_ns_package_t_package_n_';
const HOLDER = '__mosettaModules__';

// Render timeout, ordered: the channel guard force-resolves the counter at
// RENDER_TIMEOUT (head ships with whatever was collected), the stream aborts a beat later
// (hung boundaries emit their fallbacks inline — the page ships partially rendered), and the
// hard deadline catches adapters that cannot abort (preact) — that path degrades to the shell.
const RENDER_TIMEOUT_MS = 10_000;
const ABORT_DELAY_MS = 100;
const HARD_DEADLINE_MS = RENDER_TIMEOUT_MS + ABORT_DELAY_MS + 5_000;

let warnedNoBoot = false; // once per isolate — dev-log noise, not a per-request alarm

// The LINKER of an isolate: imports composed siblings (they self-register against the global
// mini-System), instantiates every MODULE id through it, and publishes the holder global
// (createAppContainer inside the app's Component reads it — the same well-known name the browser
// bootstrap uses). One per isolate: a page's isolate links its closure once; the SITE isolate
// (ADR-0052) links more as its pages need it — what was linked stays linked, a module is
// imported and instantiated once. `versions` is the root's policy (the first page's, for a site:
// one policy per project). Links run one after another (a site serves requests concurrently).
class ClosureLinker {
  private readonly loader: IModuleLoader;

  private readonly imported = new Set<string>();

  private readonly held = new Map<string, IHeldModule>();

  private queue: Promise<unknown> = Promise.resolve();

  constructor(binding: ISsrBinding, base: string, versions: unknown, baseOf?: (id: string) => string | undefined) {
    // the binding's namespaces, keyed by NORMALIZED specifier (naming canon) — every composed
    // version of a substituted package links against the same one
    const substitutions = new Map<string, Record<string, unknown>>();
    for (const [specifier, ns] of Object.entries(binding.substitutions)) {
      substitutions.set(normalizeSpecifier(specifier), (ns ?? {}) as Record<string, unknown>);
    }
    this.loader = createModuleLoader({ base, config: versions, substitutions, baseOf, warn: () => {} });
    (globalThis as Record<string, unknown>)[HOLDER] = {
      getModule: (ref: string) => this.held.get(ref),
    };
  }

  /** these ids linked (beside whatever was linked before), and the root's app among them */
  link(ids: readonly string[], rootRef: unknown): Promise<ILinkedClosure> {
    const run = this.queue.then(() => this.linkNow(ids, rootRef));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async linkNow(ids: readonly string[], rootRef: unknown): Promise<ILinkedClosure> {
    // the composed siblings passively register factories on globalThis.__mosetta__ on import.
    // The specifier is built through a VARIABLE on purpose: a `./${name}` template would trigger
    // esbuild's glob-import transform at grain-build time (a bundle-local map that cannot see the
    // isolate's composed siblings) — an opaque expression stays a NATIVE runtime import, which the
    // workerd module registry resolves (pinned by isolateSiblings).
    for (const id of ids) {
      if (this.imported.has(id)) continue;
      const specifier = `./${id}.js`;
      await import(specifier);
      this.imported.add(id);
    }
    // instantiate the MODULES (deps instantiate transitively); a failed module carries its error
    // as data — the client's error-boundary contract (useTile re-throws it per subtree)
    for (const id of ids) {
      if (id.startsWith(DEP_PREFIX) || this.held.has(id)) continue;
      try {
        const ns = await this.loader.import(id);
        this.held.set(id, { reference: id, module: (ns as { default?: unknown }).default });
      } catch (e) {
        this.held.set(id, { reference: id, error: e as Error });
      }
    }
    const rootModule = typeof rootRef === 'string' ? this.held.get(rootRef)?.module : undefined;
    const app = rootModule && typeof (rootModule as { Component?: unknown }).Component === 'function'
      ? (rootModule as { Component: unknown })
      : null;
    // stylesheets are the SHELL's business: the head declares css for the whole styled
    // non-lazy tree, not just the rendered closure — nothing to collect here
    return { app };
  }
}

/** a page's isolate: its closure linked once (the caller memoizes) */
function linkClosure(
  binding: ISsrBinding,
  { base, ids, versions, rootRef, baseOf }: { base: string; ids: readonly string[]; versions: unknown; rootRef: unknown; baseOf?: (id: string) => string | undefined },
): Promise<ILinkedClosure> {
  return new ClosureLinker(binding, base, versions, baseOf).link(ids, rootRef);
}

// The page ENVELOPE — the stored doc enriched at render time (the doc itself stays
// environment-agnostic): `hostBase` (the provider root bootstrap resolves against) and
// `ssrRendered` (whether the server ACTUALLY rendered the app — the client's hydration mirror
// pass keys off THIS, not the raw `ssr` flag: previews and degraded pages carry ssr:true but
interface IShellOptions {
  envelope: TMosaicEnvelope;
  preview: boolean;
  /** not the page as published (a fallback, a missing module): served, never kept at the edge */
  degraded?: boolean;
  /** internal route pattern and page ID reported back to FactoryGate for telemetry (stripped in outward) */
  matchedRoute?: string;
  matchedPage?: string;
  /** the head the protocol writes before any block does: canonical, alternates, the share card */
  seo?: readonly IHeadTag[];
  // the declared browser closure: boot scripts (loader + systemjs-module
  // entries), preload hints for the transitive artifact closure, stylesheets of the styled
  // non-lazy tree — all resolved against hostBase. scriptEntries null → the root has no script
  // facet: the shell ships WITHOUT boot scripts (visible SSR markup, no hydration) — the fetch
  // path warns.
  boot: IBrowserBoot;
  // the app to server-render INTO #root (SSR epic); null → empty #root (client renders). The
  // ELEMENT is built by the render helper — the per-request head channel rides the props.
  app: { Component: unknown } | null;
}

// The doctype is the PROTOCOL's, not the renderer's: no html renderer emits it, and a document
// without it is quirks mode. Prepended to whatever stream the binding produced.
/**
 * What THIS request said to the page's pattern — computed per request, never a constant of the
 * isolate: one cached isolate serves `/blog/a` and `/blog/b` alike. The language prefix is
 * stripped before matching; a malformed pattern yields an empty match that still names the
 * language (the shell's `<html lang>` needs it).
 */
function routeOf(pattern: unknown, url: URL, languages: ILanguages): IRouteMatch {
  const { lang, pathname } = languageOfPath(url.pathname, languages);
  const target = new URL(url);
  target.pathname = pathname;
  let match: IRouteMatch | null = null;
  try {
    match = typeof pattern === 'string' ? matchPattern(parsePattern(pattern), target) : null;
  } catch { /* a malformed pattern matches nothing */ }
  const search: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    // the platform's own parameters are not the page's: the preview token, the editor's bridge,
    // the mark that asks for the document instead of the html
    if (key !== 'previewToken' && key !== 'editorBridge' && key !== DOCUMENT_QUERY_PARAM) search[key] = value;
  });
  return {
    ...(match ?? { pattern: typeof pattern === 'string' ? pattern : '', params: {}, query: {} }),
    lang,
    addressing: { scheme: 'prefix', languages: [...languages.languages], defaultLanguage: languages.defaultLanguage },
    path: pathname,
    search,
  };
}

// embed JSON safely inside <script> (prevent </script> / <!-- breakout)
const safeJson = (v: unknown): string => JSON.stringify(v).replace(/</g, '\\u003c');

const attr = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/**
 * The page's boot, as the PROTOCOL writes it — no binding makes these: #pageContent first (the
 * loader reads it synchronously), then the loader, then the entries (processed on
 * DOMContentLoaded). Boot urls are content-addressed (`?v=<hash>`, see collectBrowserBoot): a
 * rebuild under an unchanged version is a new address. No script facet on the root → the envelope
 * alone (visible markup, no hydration).
 */
function bootTailHtml(envelope: TMosaicEnvelope, boot: IBrowserBoot): string {
  const base = envelope.hostBase;
  const tags = [`<script id="pageContent" type="application/json">${safeJson(envelope)}</script>`];
  if (boot.loaderPath) {
    // with CORS, like the stylesheets: the copy the browser keeps answers a later CORS read.
    // A path of another code source is already absolute (its base, see collectBrowserBoot)
    tags.push(`<script src="${attr(bootUrl(base, boot.loaderPath))}" crossorigin="anonymous"></script>`);
    for (const link of boot.entryLinks) {
      const sri = link.integrity ? ` integrity="${attr(link.integrity)}" crossorigin="anonymous"` : '';
      tags.push(`<script type="mosetta-module" src="${attr(bootUrl(base, link.path))}"${sri}></script>`);
    }
  }
  return tags.join('');
}

/**
 * The finished document: the doctype when the renderer did not write one (it is the protocol's —
 * a document without it is quirks mode), and the boot appended at the end of <body>. Appended
 * only once the renderer's stream ENDED: that is when every node — suspended ones included — has
 * rendered, so what the tail serializes is final. The render is buffered anyway (the head waits
 * for the body), so reading the stream whole costs nothing that was streaming before.
 */
async function withBootTail(stream: ReadableStream, tail: () => string): Promise<string> {
  // one doctype, the protocol's spelling — whatever the renderer wrote (react writes its own)
  const html = `<!doctype html>${(await new Response(stream).text()).replace(/^\s*<!doctype[^>]*>/i, '')}`;
  const at = html.lastIndexOf('</body>');
  return at === -1 ? html + tail() : html.slice(0, at) + tail() + html.slice(at);
}

export function createRootRenderer(binding: ISsrBinding): IRootRenderer {
  // the catalog and its graph, built ONCE per isolate: an isolate's env never changes (keyed by
  // the env object — tests hand one module several)
  const catalogs = new WeakMap<object, Promise<ILineTileDescriptor>>();
  const noEnv = {};
  const tileDescriptorFor = (env: ISiteLineEnv | undefined) => {
    const key = env ?? noEnv;
    let kept = catalogs.get(key);
    if (!kept) {
      kept = (async () => {
        let entities: readonly unknown[] = (env?.PROVIDERS ?? []).flatMap((p) => p.modules ?? []);
        const name = env?.CATALOG_MODULE;
        if (typeof name === 'string' && CATALOG_MODULE_RE.test(name)) {
          // through a variable, as the siblings: a native import the isolate's registry resolves
          const specifier = `./${name}`;
          const loaded = (await import(specifier)) as { default?: unknown };
          if (Array.isArray(loaded.default)) entities = loaded.default;
        }
        const catalog = tileDescriptorsOf(entities);
        return { catalog, graph: fullGraphOf(catalog), ...tileHostBasesOf(env?.PROVIDERS ?? [], catalog) };
      })();
      catalogs.set(key, kept);
      kept.catch(() => catalogs.delete(key));
    }
    return kept;
  };

  // the linked closure is an isolate-level constant (env/data are fixed per cacheId) — link once
  let linked: Promise<ILinkedClosure> | null = null;
  // THE SITE (ADR-0052): what the isolate keeps for as long as it lives — the published content
  // it read (valid while the runner vouches for the same content generation) and the linker that
  // links more as its pages need it
  const siteContent = new PublishedBlueprintCache();
  // one linker per version policy: a page whose policy differs from another's must not link
  // through a registry that resolved the other's versions (the browser follows each page's own)
  const siteLinkers = new Map<string, ClosureLinker>();
  // the pages as they render, least recently used out first, weighed by their documents' size —
  // a long-lived isolate must not keep every page a crawler ever asked for
  // values, not promises: a page in the making belongs to its request (its reads die with it)
  const sitePages = new Map<string, { page: IBlueprint; bytes: number }>();
  let sitePagesBytes = 0;
  // bumped by every drop: a page built for an older generation never lands after it
  let sitePagesRound = 0;
  const forgetSitePages = () => {
    sitePages.clear();
    sitePagesBytes = 0;
    sitePagesRound += 1;
  };
  const siteRouter = new PatternRouter();
  let sitePrefabs: ((unit: IUnitRef) => Promise<IUnitSource | null>) | null = null;

  /**
   * A page of the site as it renders: the document, its prefabs live, its article lists filled.
   * Kept while the generation is vouched for — a publish changes the prefabs and the lists too.
   */
  const sitePage = (repo: PublishedBlueprints, base: string, baseOfNamespace: (ns: string) => string | undefined, name: string, rev: number, vouched: boolean, disabled: readonly string[]): Promise<IBlueprint | null> => {
    const key = `${name}@${rev}`;
    const kept = vouched ? sitePages.get(key) : undefined;
    if (kept) {
      sitePages.delete(key);
      sitePages.set(key, kept);
      return Promise.resolve(kept.page);
    }
    const made = (async (): Promise<IBlueprint | null> => {
      const stored = await repo.doc(name, rev);
      // an ADDRESS of the site is the runner's to serve, never a page to render
      if (!stored || isEndpointDoc(stored)) return null;
      const namespace = await repo.namespace();
      sitePrefabs ??= prefabLoader((ns) => baseOfNamespace(ns) ?? base);
      const library = sitePrefabs;
      const expanded = await expandUnits(stored as unknown as IBlueprintNodeDoc, (unit) => (unit.namespace === namespace ? repo.prefab(unit.name) : library(unit)));
      return await enrichArticleLists(withoutDistributions(expanded.doc, disabled), repo) as unknown as IBlueprint;
    })();
    if (vouched) {
      // kept once built, by the size of its document; a page larger than half the budget is
      // built anew each time rather than pushing every other page out
      const round = sitePagesRound;
      void made.then((page) => {
        const bytes = repo.sizeOf(name, rev) ?? 0;
        if (!page || round !== sitePagesRound || sitePages.has(key) || bytes > SITE_PAGES_BUDGET_BYTES / 2) return;
        sitePages.set(key, { page, bytes });
        sitePagesBytes += bytes;
        while (sitePagesBytes > SITE_PAGES_BUDGET_BYTES) {
          const [oldest, entry] = sitePages.entries().next().value!;
          sitePages.delete(oldest);
          sitePagesBytes -= entry.bytes;
        }
      }, () => undefined);
    }
    return made;
  };

  return {
    async fetch(request: Request, env?: ISiteLineEnv): Promise<Response> {
      // composition inputs: base and catalog come from the instruction's snapshot, no fetches
      const base = withSlash(env?.PROVIDERS?.[0]?.publicBase ?? '');
      const { catalog, graph, tileHostBases, baseOf, baseOfNamespace } = await tileDescriptorFor(env);
      // the link closure is the same pure function the strategy applied to the same data:
      // agreement with the isolate's map is guaranteed by construction
      // the same set the ROUTER composed as siblings: css has no js artifact, and the react
      // family is provided by this runtime — its artifacts are neither composed nor linked
      // over the page's ALIGNED graph (versionAlignment.ts): the framework's packages at the
      // version its rule resolved to — the copy the linker remaps every edge to
      const linkIdsOf = (view: IAlignedPage<IBlueprint>): string[] => resolveClosure(collectSsrRefs(view.doc as { ssr?: unknown }), view.graph)
        .filter((id) => !isCssEntityId(id) && !isRuntimeSubstitutedId(id));
      /** the page made to run one copy of each shared package: its rule resolved, its catalog's edges led by it */
      // in a look with overrides, the blocks overridden first lead to their drafts
      const aligned = (doc: IBlueprint): IAlignedPage<IBlueprint> => alignPage(withOverrides(doc, env?.OVERRIDES), catalog, graph);
      const render = async (options: IShellOptions) => {
        // the head channel is PER RENDER — the isolate is cached and serves requests
        // concurrently, so no globals
        const channel = new HeadChannel(RENDER_TIMEOUT_MS);
        // the page's SEO head goes in first: a block writing the same key refines it
        for (const t of options.seo ?? []) channel.addToHead(t.key, t.tag, t.attributes);
        // the channel rides the ROOT's props (→ createAppContainer → HEAD_WRITER_TOKEN) so head
        // writes and action counting from anywhere in the tree reach this render. requestOrigin
        // lets server-executed actions target the SAME endpoint the browser uses (absolute).
        const shellChannel: IShellChannel = {
          addToHead: channel.addToHead.bind(channel),
          beginAction: channel.beginAction.bind(channel),
          completeAction: channel.completeAction.bind(channel),
          shipSettings: channel.shipSettings.bind(channel),
          requestOrigin: new URL(request.url).origin,
        };

        // timeout order matters: force-resolve FIRST (head ships with what was collected),
        // abort a beat later (hung boundaries fall back inline instead of hanging the render)
        const abort = new AbortController();
        void channel.waitSettled().then(() => {
          if (channel.forced) setTimeout(() => abort.abort(new Error('mosetta ssr render timeout')), ABORT_DELAY_MS);
        });

        const produce = binding.renderShell({
          envelope: options.envelope,
          preview: options.preview,
          boot: options.boot,
          app: options.app,
          channel: shellChannel,
          waitHead: () => channel.waitSettled(),
          headTags: () => channel.entries(),
          signal: abort.signal,
        });
        // adapters that cannot abort (preact) hang past the guard — the hard deadline turns
        // that into a rejection the callers degrade to the shell
        let hardTimer: ReturnType<typeof setTimeout>;
        const hardDeadline = new Promise<never>((_, reject) => {
          hardTimer = setTimeout(() => reject(new Error('mosetta ssr render deadline')), HARD_DEADLINE_MS);
        });
        try {
          const stream = await Promise.race([produce, hardDeadline]);
          // the envelope is built only now, when every node has rendered and declared what it ships
          const html = await withBootTail(stream, () => bootTailHtml(withShippedSettings(options.envelope, channel.shipped()), options.boot));
          const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
          // a forced head shipped what was collected by then: the actions were not all in
          if (options.degraded || channel.forced) headers.set(DEGRADED_HEADER, '1');
          if (options.matchedRoute) headers.set(MATCHED_ROUTE_HEADER, options.matchedRoute);
          if (options.matchedPage) headers.set(MATCHED_PAGE_HEADER, options.matchedPage);
          return new Response(html, { headers });
        } finally {
          clearTimeout(hardTimer!);
          produce.catch(() => {}); // the raced-out branch must not surface as unhandled
        }
      };

      // the declared browser closure: the root's script facet drives the boot;
      // no facet in the provider's manifest → a shell WITHOUT boot scripts (visible SSR markup,
      // no hydration)
      // unified catalog: boot and the envelope slice come from the instruction's snapshot
      const bootOf = (view: IAlignedPage<IBlueprint>): { boot: IBrowserBoot; slice: TTileDescriptors } => {
        const boot = collectBrowserBoot(view.doc, view.catalog, tileHostBases);
        if (!boot.scriptEntries && !warnedNoBoot) {
          warnedNoBoot = true;
          console.warn('[mosetta ssr] page root has no script facet — the page ships without boot scripts and will not hydrate');
        }
        return { boot, slice: mosaicTileSlice(view.doc, view.catalog) };
      };

      // A LIVE page rendered — the html, or its document (ADR-0051): `link` links the page's
      // closure and answers its root's app (a page's isolate links once, the site links more)
      /** `partial` — the closure is linked without modules the isolate could not get */
      const renderLive = async (view: IAlignedPage<IBlueprint>, languages: ILanguages, link: (ids: readonly string[]) => Promise<ILinkedClosure>, partial = false, origin: string | null = null): Promise<Response> => {
        const page = view.doc;
        const { boot, slice } = bootOf(view);
        const url = new URL(request.url);
        const route = routeOf(page.pattern, url, languages);
        const lang = route.lang ?? languages.defaultLanguage;
        // the page's words about itself in the reader's language — the head and the shipped envelope alike
        const meta = metaInLanguage((page as { meta?: IPageMeta }).meta, lang);
        const seo = seoHeadTags({
          publicOrigin: publicOriginOf(request),
          pathname: languageOfPath(url.pathname, languages).pathname,
          lang,
          languages,
          meta,
          preview: false,
          icon: siteIconOf(request),
        });
        const shellOf = (ssrRendered: boolean): IShellOptions => ({
          envelope: { ...page, meta, route, hostBase: base, ...providersOf(tileHostBases), ssrRendered, catalog: slice, ...(origin ? { origin } : {}), ...lookOf(env) },
          preview: false,
          matchedRoute: typeof page.pattern === 'string' ? page.pattern : '',
          matchedPage: typeof page.name === 'string' ? page.name : '',
          seo,
          boot,
          app: null,
        });
        // the DOCUMENT form (ADR-0051): the same envelope the html would carry in #pageContent,
        // as json, plus the head the protocol writes — for a client-side move onto this page.
        // No render: nothing a render collects (the action cache, shipped settings) ships; the
        // blocks ask for their data once they are on the page
        if (url.searchParams.has(DOCUMENT_QUERY_PARAM)) {
          const document = { ...shellOf(false).envelope, head: seo };
          return new Response(JSON.stringify(document), {
            headers: { 'content-type': 'application/json; charset=utf-8', 'x-mosetta-document': '1' },
          });
        }
        const linkIds = linkIdsOf(view);
        if (linkIds.length) {
          // SERVER RENDER (effective-ssr): link the closure, render Component into #root.
          // Failures — linking OR rendering — degrade to the empty shell (client renders).
          try {
            const closure = await link(linkIds);
            // the render helper builds the Component element itself — same-envelope parity plus
            // the per-request head channel on the props
            return await render({
              ...shellOf(closure.app !== null),
              app: closure.app,
              degraded: partial || closure.app === null,
            });
          } catch (e) {
            // visible in dev logs — the WHY of a degraded page must not vanish
            console.error('[mosetta ssr] server render failed — degrading to the shell:', e);
            return render({ ...shellOf(false), degraded: true });
          }
        }
        return render(shellOf(false));
      };

      // A DRAFT (or a read-only revision) as the editor previews it: read PER REQUEST from the
      // content store — a draft mutates under its id, the token comes from the request's URL —
      // its prefabs expanded live and its article lists filled the way a live page's are (the
      // preview shows what publish would). An EDITABLE preview (the canvas names the agent it
      // wants) carries that agent as an extra root child — on the render copy only, before boot and
      // slice are computed off the doc, so the agent's artifacts enter the browser closure like any
      // other node's; a plain preview URL (the one shared with observers) names nothing.
      const readPreview = async (content: ConnectorHandle): Promise<{ doc: IBlueprint; route: IRouteMatch; languages: ILanguages } | Response> => {
        const previewUrl = new URL(request.url);
        const target = parsePreviewToken(previewUrl.searchParams.get('previewToken') ?? '');
        if (!target) {
          return new Response('preview: expected ?previewToken=<page>.<draftId> or <page>.r<rev>', { status: 400 });
        }
        // the manifest is read alongside the draft — languages, namespace, live prefabs and routes
        const manifestRead: Promise<ISiteManifest> = content.get(MANIFEST_PATH)
          .then(async (r) => {
            if (!r.ok) {
              await r.body?.cancel();
              return EMPTY_SITE_MANIFEST;
            }
            return parseSiteManifest(await r.json().catch(() => null)) ?? EMPTY_SITE_MANIFEST;
          })
          .catch(() => EMPTY_SITE_MANIFEST);
        const res = await content.get(previewDocPath(target));
        if (!res.ok) {
          await res.body?.cancel();
          return new Response(`preview: ${previewTargetLabel(target)} not found`, { status: 404 });
        }
        const manifest = await manifestRead;
        const ownPrefab = manifestPrefabLoader(manifest, (key) => content.get(key));
        const routeBlob = new Map(manifest.routes.map((r) => [`${r.name}@${r.rev}`, r.blob]));
        const articles = {
          routes: () => Promise.resolve(manifest.routes),
          meta: async (name: string, rev: number) => {
            const blob = routeBlob.get(`${name}@${rev}`) ?? versionPath('pages', name, rev);
            const docRes = await content.get(blob);
            if (!docRes.ok) {
              await docRes.body?.cancel();
              return null;
            }
            const meta = ((await docRes.json()) as { meta?: unknown }).meta;
            return meta && typeof meta === 'object' ? meta as Record<string, string> : null;
          },
        };
        const cfg: ISiteManifestConfig = manifest.config;
        const languages = Array.isArray(cfg.languages) ? parseLanguages(cfg) : parseLanguages(cfg.languages);
        const namespace = projectNamespaceOf(cfg);
        const prefabs = prefabLoader((ns) => baseOfNamespace(ns) ?? base);
        const liveUnit = (unit: IUnitRef): Promise<IUnitSource | null> => (unit.namespace === namespace ? ownPrefab(unit.name) : prefabs(unit));
        // a prefab previews as a page whose root is its own
        const read = (await res.json()) as unknown;
        const draftDoc = (target.kind === 'prefabs' ? prefabAsPage(read as IPrefabDoc) : read) as IBlueprintNodeDoc;
        // a disconnected distribution's blocks leave a plain preview; the EDITOR's one shows a
        // placeholder where each stood, for the author to see what the site leaves out
        const disabled = env?.DISABLED_NAMESPACES ?? [];
        const bridgeId = requestedEditorBridge(previewUrl, catalog);
        const expanded = withoutDistributions((await expandUnits(draftDoc, liveUnit)).doc, disabled, bridgeId ? editorStandIn(bridgeId) : undefined);
        const stored = await enrichArticleLists(expanded, articles) as unknown as IBlueprint;
        const route = routeOf(stored.pattern, previewUrl, languages);
        return { doc: bridgeId ? withEditorBridge(stored, bridgeId, disabled) : stored, route, languages };
      };

      /** a preview rendered: `link` links its closure (the app of its root), or the shell alone */
      const renderPreview = async (preview: { view: IAlignedPage<IBlueprint>; route: IRouteMatch; languages: ILanguages; origin?: string | null }, link: ((ids: readonly string[]) => Promise<ILinkedClosure>) | null): Promise<Response> => {
        const { view, route, languages, origin } = preview;
        const doc = view.doc;
        const { boot: previewBoot, slice: previewSlice } = bootOf(view); // the DOC is per-request
        const previewShell = (ssrRendered: boolean): IShellOptions => ({
          envelope: { ...doc, meta: metaInLanguage((doc as { meta?: IPageMeta }).meta, route.lang ?? languages.defaultLanguage), route, hostBase: base, ...providersOf(tileHostBases), ssrRendered, catalog: previewSlice, ...(origin ? { origin } : {}), ...lookOf(env) },
          preview: true, boot: previewBoot, app: null,
          seo: seoHeadTags({ publicOrigin: '', pathname: '/', lang: '', languages, meta: (doc as { meta?: IPageMeta }).meta, preview: true, icon: siteIconOf(request) }),
        });
        const ids = link ? linkIdsOf(view) : [];
        if (link && ids.length) {
          try {
            const closure = await link(ids);
            return await render({ ...previewShell(closure.app !== null), app: closure.app });
          } catch (e) {
            console.error('[mosetta ssr] preview server render failed — degrading to the shell:', e);
            return render(previewShell(false));
          }
        }
        return render(previewShell(false));
      };

      // THE SITE (ADR-0052/0053): every page of the project in one isolate — live pages, the
      // previews of drafts, the robots and the sitemap, 404 and 410 — the content read here, a
      // page's closure linked out of this isolate's own map; what the map lacks is asked of the
      // runner BY REFERENCE, a page of another engine is handed to that engine's site
      if (env?.SITE === true) {
        const contentProvider = parseStoreConnectors([env.CONTENT_PROVIDER], env as unknown as Record<string, unknown>)[0];
        if (!contentProvider) return new Response('site: CONTENT_PROVIDER is not configured', { status: 500 });
        const composed = new Set(Array.isArray(env.COMPOSED) ? env.COMPOSED : []);
        const replayed = request.headers.has(RECOMPOSED_HEADER);
        const engine = typeof env.SITE_ENGINE === 'string' ? env.SITE_ENGINE : null;
        /**
         * The page's root is of another engine: the runner replays it in that engine's site and
         * remembers the address for it. A request handed over already is rendered here, whatever
         * (hop = 1) — a page that moved to another root is handed back the same way next time.
         */
        const handedOver = request.headers.has(SITE_ENGINE_HEADER);
        const otherEngine = (doc: IBlueprint): Response | null => {
          const wanted = ssrFullIdOf((doc as { reference?: unknown }).reference);
          if (!engine || !wanted || wanted === engine || replayed || handedOver) return null;
          return new Response(null, { status: 421, headers: { [SITE_ENGINE_HEADER]: wanted } });
        };
        /** the page's closure, linked — or the ids this map lacks, asked of the runner */
        let partial = false;
        const linkOrAsk = (view: IAlignedPage<IBlueprint>): Response | ((ids: readonly string[]) => Promise<ILinkedClosure>) => {
          const doc = view.doc;
          const wanted = linkIdsOf(view);
          // a replayed request that still lacks something (an id with no artifact) renders without
          // it: the nodes degrade, the page does not fail
          const missing = wanted.filter((id) => !composed.has(id) && catalog[id] !== undefined);
          if (missing.length && !replayed) {
            return new Response(JSON.stringify({ ids: missing }), {
              status: 409,
              headers: { 'content-type': 'application/json; charset=utf-8', [RECOMPOSE_REFS_HEADER]: '1' },
            });
          }
          partial = missing.length > 0;
          const linkable = wanted.filter((id) => composed.has(id));
          const meta = doc as { settings?: { versions?: unknown }; reference?: unknown };
          const policy = JSON.stringify(meta.settings?.versions ?? null);
          let linker = siteLinkers.get(policy);
          if (!linker) {
            linker = new ClosureLinker(binding, base, meta.settings?.versions, baseOf);
            siteLinkers.set(policy, linker);
          }
          const chosen = linker;
          return () => chosen.link(linkable, meta.reference);
        };

        // the PREVIEW of a draft: the runner composed this site with a grant on the drafts (the
        // access gate keeps the address to editors)
        if (env.PREVIEW === true) {
          const preview = await readPreview(new ConnectorHandle(contentProvider));
          if (preview instanceof Response) return preview;
          // the engine by the root at its latest (a tool) — the same one the runner chose by
          const view = aligned(preview.doc);
          const handOver = otherEngine(view.doc);
          if (handOver) return handOver;
          const link = linkOrAsk(view);
          if (link instanceof Response) return link;
          const token = new URL(request.url).searchParams.get('previewToken');
          return renderPreview({ view, route: preview.route, languages: preview.languages, origin: token ? previewOrigin(token, env?.LOOK) : null }, link);
        }

        // the content's generation, as the runner read it for this request: the same one keeps
        // everything read so far, another one drops it. Without it (a runner that keeps no
        // marker — dev) the repository asks the marker itself and reads anew what changed
        const generation = request.headers.get(CONTENT_GENERATION_HEADER);
        const repo = new PublishedBlueprints({ providers: [contentProvider], cache: siteContent });
        if (generation !== null) {
          if (repo.vouch(generation)) forgetSitePages();
        } else {
          await repo.refresh();
        }
        const url = new URL(request.url);
        const reading = request.method === 'GET' || request.method === 'HEAD';
        if (reading && url.pathname === '/robots.txt') {
          return new Response(robotsTxt(publicOriginOf(request)), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': SEO_CACHE_CONTROL } });
        }
        const [languages, routes] = await Promise.all([repo.languages(), repo.routes()]);
        if (reading && url.pathname === '/sitemap.xml') {
          // a revision document is immutable and kept by the repository: each is read once, all at once
          const docs = await Promise.all(routes.map((r) => repo.doc(r.name, r.rev) as Promise<{ ssr?: unknown; meta?: { noindex?: unknown; date?: unknown } } | null>));
          const pages: ISitemapPage[] = [];
          routes.forEach((r, i) => {
            const doc = docs[i];
            if (!isIndexable(r.pattern, doc)) return;
            pages.push({ pattern: r.pattern, ...(typeof doc?.meta?.date === 'string' ? { date: doc.meta.date } : {}) });
          });
          return new Response(sitemapXml(publicOriginOf(request), pages, languages), { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': SEO_CACHE_CONTROL } });
        }
        const routeUrl = new URL(url);
        routeUrl.pathname = languageOfPath(url.pathname, languages).pathname;
        const resolved = siteRouter.resolve(routes, routeUrl);
        if (!resolved) {
          // a page deleted while live answers 410 — search engines drop it instead of retrying
          const gone = await repo.gone();
          const wasHere = gone.length > 0 && siteRouter.resolve(gone.map((pattern) => ({ pattern, name: 'gone', rev: 1 })), routeUrl);
          if (wasHere) return new Response(GONE_HTML, { status: 410, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': SEO_CACHE_CONTROL } });
          return new Response('site: no page at this address', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
        }
        const page = await sitePage(repo, base, baseOfNamespace, resolved.route.name, resolved.route.rev, generation !== null, env?.DISABLED_NAMESPACES ?? []);
        if (!page) return new Response(`site: page ${resolved.route.name}/${resolved.route.rev} not found`, { status: 404 });
        const view = aligned(page);
        const handOver = otherEngine(view.doc);
        if (handOver) return handOver;
        const link = linkOrAsk(view);
        if (link instanceof Response) return link;
        return renderLive(view, languages, link, partial, pageOrigin(resolved.route.name, env?.LOOK));
      }

      // live page: the doc is an isolate-level constant (env), the collection version keys the cacheId
      if (env?.PAGE && env.PREVIEW !== true) {
        const view = aligned(env.PAGE);
        const pageMeta = view.doc as { settings?: { versions?: unknown }; reference?: unknown };
        return renderLive(view, env.LANGUAGES ?? DEFAULT_LANGUAGES, (ids) => (linked ??= linkClosure(binding, { base, ids, versions: pageMeta.settings?.versions, rootRef: pageMeta.reference, baseOf })));
      }

      // nothing else is rendered: a site (live pages, previews) or a page handed over directly
      return new Response('ssr: nothing to render — neither a site nor a page', { status: 500 });
    },
  };
}
