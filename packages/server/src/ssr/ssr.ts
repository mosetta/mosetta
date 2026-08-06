// createSsrModule: the ENGINE behind the SSR facet of an app module — closure linking, the shell,
// streaming, the head channel, preview tokens. Everything here is protocol and server; the render
// RUNTIME arrives as a parameter (react, preact/compat, whatever renders a tree into a stream).
//
// The DEFINER a coder writes lives with its binding — `defineSsrModule()` in @distrojs/react/ssr —
// because the choice of renderer is the binding's, not the protocol's. NO JSX in this file: react
// arrives from outside, so a fixed jsx-runtime cannot be assumed — everything is react.createElement.
//
// An effective-ssr page's verdict composes the page's module CLOSURE as map siblings and lists
// their names in data.CLIENT_MODULES (stage 2). This module imports the siblings (they
// self-register against the global mini-System), links the app's Component through the SAME
// version-policy resolution the client uses, and renders it INTO #root of the shell stream.
// No CLIENT_MODULES → the degenerate case: the empty-#root shell (the client renders).
// Any server-render failure degrades to the shell too — SSR is an optimization, never a 500.
import { requestedEditorBridge, withEditorBridge } from '../editorBridge';
import { parsePreviewToken } from '../previewToken';
import { collectBrowserBoot, catalogOf, catalogSlice, graphOf } from '../scriptEntries';
import { collectSsrRefs, resolveClosure, isCssEntityId, isRuntimeSubstitutedId } from '../router/closure';
import type { TCatalog } from '../scriptEntries';
import type { IBrowserBoot } from '../scriptEntries';
import type { IPage } from '../types';
import { HeadChannel } from './headChannel';
import { MiniSystem } from './miniSystem';
import { normalizeSpecifier } from '@distrojs/runtime/naming';
import { parseProviders, ProviderHandle } from '@distrojs/provider';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TElement = any;

export interface ISsrReact {
  createElement(type: unknown, props?: unknown, ...children: unknown[]): TElement;
  Fragment?: unknown;
  // Suspense hosts HeadTags inside <head>; absent → the head channel degenerates
  // (collected tags are dropped, everything else renders as before)
  Suspense?: unknown;
}

export interface ISsrRuntime {
  react: ISsrReact;
  // namespaces for the substitution registry — what client artifacts link their externalized
  // react-family deps against (EVERY composed version collapses onto these: singleton-by-runtime)
  jsxRuntime?: unknown; // 'react/jsx-runtime'
  reactDom?: unknown; // 'react-dom' (client/server split is the coder's concern)
  // NORMALIZED streaming signature: react-dom/server and preact differ radically — the coder
  // adapts their runtime to this shape. `options.signal` powers the render timeout;
  // an adapter that cannot abort (preact) may ignore it — the hard deadline still degrades.
  // A react-style result carries `allReady`, awaited before a byte is read (buffered mode).
  renderToReadableStream(
    element: TElement,
    options?: { signal?: AbortSignal },
  ): ReadableStream | Promise<ReadableStream>;
}

// snapshot of the provider at composition time: base + catalog entities
export interface IProviderSnapshot {
  readonly publicBase?: string;
  readonly modules?: readonly unknown[];
}

export interface ISsrIsolateEnv {
  // composition inputs: the isolate is a pure function of the verdict, it fetches nothing itself.
  // PAGE — the composition doc (linking always follows it; in live it is also what renders).
  readonly PROVIDERS?: readonly IProviderSnapshot[];
  readonly PAGE?: IPage;
  // explicit preview mode: the render doc is fetched PER REQUEST by the revision from
  // previewToken (WYSIWYG); PAGE remains composition-only
  readonly PREVIEW?: boolean;
  // the preview's content provider: the read key is propagated — the draft is re-read by a
  // SIGNED handle at the source key; the entry's shape is validated (composition data)
  readonly CONTENT_PROVIDER?: unknown;
}

export interface ISsrModule {
  fetch(request: Request, env?: ISsrIsolateEnv): Promise<Response>;
}

// the IModule shape the client's useModule consumes (module or error — never throws on load)
interface IHeldModule {
  reference: string;
  module?: unknown;
  error?: Error;
}

interface ILinkedClosure {
  app: { Component: unknown } | null;
}

// embed JSON safely inside <script> (prevent </script> / <!-- breakout) — same rule as the
// string ShellRenderer
const safeJson = (v: unknown): string => JSON.stringify(v).replace(/</g, '\\u003c');
const withSlash = (u: string): string => (u && !u.endsWith('/') ? `${u}/` : u);

const DEP_PREFIX = '_ns_package_t_package_n_';
const HOLDER = '__distrojsModules__';

// Render timeout, ordered: the channel guard force-resolves the counter at
// RENDER_TIMEOUT (head ships with whatever was collected), the stream aborts a beat later
// (hung boundaries emit their fallbacks inline — the page ships partially rendered), and the
// hard deadline catches adapters that cannot abort (preact) — that path degrades to the shell.
const RENDER_TIMEOUT_MS = 10_000;
const ABORT_DELAY_MS = 100;
const HARD_DEADLINE_MS = RENDER_TIMEOUT_MS + ABORT_DELAY_MS + 5_000;

let warnedNoBoot = false; // once per isolate — dev-log noise, not a per-request alarm

// Import the composed siblings (they self-register), instantiate every MODULE id through the
// mini-System, publish the holder global (createAppContainer inside the app's Component reads
// it — same well-known name the browser bootstrap uses) and fetch the styles manifest for css
// links. Everything here is an ISOLATE constant (the closure — and for previews the version
// policy and root, hashed into the cacheId — is fixed per isolate) — the caller memoizes at
// module level. `versions`/`rootRef` come as PARAMETERS: live pages read them from env.PAGE,
// previews from the per-request-fetched draft (same values on every request of one isolate).
async function linkClosure(
  runtime: ISsrRuntime,
  { base, ids, versions, rootRef }: { base: string; ids: readonly string[]; versions: unknown; rootRef: unknown },
): Promise<ILinkedClosure> {
  const substitutions = new Map<string, Record<string, unknown>>();
  const sub = (spec: string, ns: unknown): void => {
    if (ns) substitutions.set(normalizeSpecifier(spec), ns as Record<string, unknown>);
  };
  sub('react', runtime.react);
  sub('react/jsx-runtime', runtime.jsxRuntime);
  sub('react-dom', runtime.reactDom ?? {});
  // client artifacts import createRoot/hydrateRoot at top level but only CALL them when
  // mounting (script facets — never on the server): an empty namespace links fine
  sub('react-dom/client', runtime.reactDom ?? {});

  const system = new MiniSystem(base, versions, substitutions);
  (globalThis as Record<string, unknown>).System = system;
  // the composed siblings register against the GLOBAL System on import (named registers).
  // The specifier is built through a VARIABLE on purpose: a `./${name}` template would trigger
  // esbuild's glob-import transform at grain-build time (a bundle-local map that cannot see the
  // isolate's composed siblings) — an opaque expression stays a NATIVE runtime import, which the
  // workerd module registry resolves (pinned by isolateSiblings).
  for (const id of ids) {
    const specifier = `./${id}.js`;
    await import(specifier);
  }

  // instantiate the page's MODULES (deps instantiate transitively); a failed module carries its
  // error as data — the client's error-boundary contract (useModule re-throws it per subtree)
  const held = new Map<string, IHeldModule>();
  const moduleIds = ids.filter((id) => !id.startsWith(DEP_PREFIX));
  for (const id of moduleIds) {
    try {
      const ns = await system.import(id);
      held.set(id, { reference: id, module: (ns as { default?: unknown }).default });
    } catch (e) {
      held.set(id, { reference: id, error: e as Error });
    }
  }
  (globalThis as Record<string, unknown>)[HOLDER] = {
    getModule: (ref: string) => held.get(ref),
  };

  const rootModule = typeof rootRef === 'string' ? held.get(rootRef)?.module : undefined;
  const app = rootModule && typeof (rootModule as { Component?: unknown }).Component === 'function'
    ? (rootModule as { Component: unknown })
    : null;

  // stylesheets are the SHELL's business now: the head declares css for the whole
  // styled non-lazy tree, not just the rendered closure — nothing to collect here
  return { app };
}

// The page ENVELOPE — the stored doc enriched at render time (the doc itself stays
// environment-agnostic): `hostBase` (the provider root bootstrap resolves against) and
// `ssrRendered` (whether the server ACTUALLY rendered the app — the client's hydration mirror
// pass keys off THIS, not the raw `ssr` flag: previews and degraded pages carry ssr:true but
// arrive with an empty #root). The SAME envelope object is stamped into #pageContent AND handed
// to the server-rendered Component — parity by construction.
type TEnvelope = IPage & { hostBase: string; ssrRendered: boolean };

interface IShellOptions {
  envelope: TEnvelope;
  preview: boolean;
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

// what the render helper adds on top of the caller's options
interface IShellRenderOptions extends IShellOptions {
  appElement: TElement | null;
  // HeadTags under Suspense — collected head tags ship once the body settled
  headTags: TElement | null;
}

// the <html> shell as an element tree — the createElement twin of ShellRenderer.render
function shellElement(h: ISsrReact['createElement'], { envelope, preview, boot, appElement, headTags }: IShellRenderOptions): TElement {
  const raw = (html: string) => ({ dangerouslySetInnerHTML: { __html: html } });
  const base = envelope.hostBase;
  const { scriptEntries } = boot;
  // boot order matters: #pageContent BEFORE the loader (the resolver prolog reads
  // it synchronously), entries after the loader (processed on DOMContentLoaded). Boot artifacts
  // live in version-qualified module folders — immutable URLs, no ?v=. No script facet on the
  // root → no boot scripts at all (the page data is still embedded).
  const bootTags = [
    h('script', { id: 'pageContent', type: 'application/json', ...raw(safeJson(envelope)) }),
    ...(scriptEntries
      ? [
        h('script', { src: `${base}modules/${scriptEntries.loaderId}/system.js` }),
        ...scriptEntries.entryIds.map((id) => h('script', { type: 'systemjs-module', src: `${base}modules/${id}/${id}.js` })),
      ]
      : []),
  ];
  return h(
    'html',
    null,
    h(
      'head',
      null,
      h('meta', { charSet: 'utf-8' }),
      h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('title', null, 'distrojs'),
      h('style', raw('html,body,#root{margin:0;padding:0}')),
      // the declared browser closure: warm the whole artifact wave during parsing
      // (systemjs loads via script injection → classic-script destination, `as="script"`)…
      // SRI: cross-origin integrity requires CORS → crossorigin=anonymous
      ...boot.preloadPaths.map((l) => h('link', { rel: 'preload', as: 'script', href: `${base}${l.path}`, ...(l.integrity ? { integrity: l.integrity, crossOrigin: 'anonymous' } : {}) })),
      // …and the css of EVERY styled non-lazy tree module — client-rendered parts included
      ...boot.stylePaths.map((l) => h('link', { rel: 'stylesheet', href: `${base}${l.path}`, ...(l.integrity ? { integrity: l.integrity, crossOrigin: 'anonymous' } : {}) })),
      headTags ?? null,
      // the flag must exist BEFORE any boot script runs — ModuleTreeRoot reads it to wrap the
      // tree in ProvidePreview (the whole iframe realm is a preview)
      preview ? h('script', raw('window.__distrojsPreview=true')) : null,
      ...bootTags,
    ),
    h(
      'body',
      null,
      h('div', { id: 'root' }, appElement),
    ),
  );
}

// react's stream starts at <html> — the doctype is prepended on the wire
function withDoctype(stream: ReadableStream): ReadableStream {
  const { readable, writable } = new TransformStream();
  void (async () => {
    const writer = writable.getWriter();
    await writer.write(new TextEncoder().encode('<!doctype html>'));
    writer.releaseLock();
    await stream.pipeTo(writable);
  })();
  return readable;
}

export function createSsrModule(runtime: ISsrRuntime): ISsrModule {
  // the linked closure is an isolate-level constant (env/data are fixed per cacheId) — link once
  let linked: Promise<ILinkedClosure> | null = null;

  return {
    async fetch(request: Request, env?: ISsrIsolateEnv): Promise<Response> {
      // composition inputs: base and catalog come from the verdict's snapshot, no fetches
      const base = withSlash(env?.PROVIDERS?.[0]?.publicBase ?? '');
      const catalog = catalogOf((env?.PROVIDERS ?? []).flatMap((p) => p.modules ?? []));
      // the link closure is the same pure function the strategy applied to the same data:
      // agreement with the isolate's map is guaranteed by construction
      // the same set the ROUTER composed as siblings: css has no js artifact, and the react
      // family is provided by this runtime — its artifacts are neither composed nor linked
      const linkIdsOf = (doc: IPage): string[] => resolveClosure(collectSsrRefs(doc as { ssr?: unknown }), graphOf(catalog))
        .filter((id) => !isCssEntityId(id) && !isRuntimeSubstitutedId(id));
      const h = runtime.react.createElement.bind(runtime.react);
      const Suspense = runtime.react.Suspense;
      const render = async (options: IShellOptions) => {
        // the head channel is PER RENDER — the isolate is cached and serves requests
        // concurrently, so no globals
        const channel = new HeadChannel(RENDER_TIMEOUT_MS);
        const HeadTags = () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol
          if (!channel.settled) throw channel.waitSettled();
          // the key attribute lets the browser twin (DomHeadWriter) UPSERT over these tags
          return channel.entries().map(([key, e]) => h(e.tag, {
            key,
            'data-distro-head-key': key,
            ...e.attributes,
            ...(e.html !== undefined ? { dangerouslySetInnerHTML: { __html: e.html } } : {}),
          }));
        };
        const headTags = Suspense ? h(Suspense, { fallback: null }, h(HeadTags, null)) : null;
        // the app element is built HERE so the per-request channel rides the Component props
        // (→ createAppContainer → HEAD_WRITER_TOKEN); the envelope object is the
        // SAME one stamped into #pageContent — parity by construction. requestOrigin lets
        // server-executed actions target the SAME endpoint the browser uses (absolute).
        const ssrChannel = {
          addToHead: channel.addToHead.bind(channel),
          beginAction: channel.beginAction.bind(channel),
          completeAction: channel.completeAction.bind(channel),
          requestOrigin: new URL(request.url).origin,
        };
        const appElement = options.app
          ? h((options.app).Component, { moduleTreeNode: options.envelope, ssrChannel })
          : null;

        // timeout order matters: force-resolve FIRST (head ships with what was collected),
        // abort a beat later (hung boundaries fall back inline instead of hanging allReady)
        const abort = new AbortController();
        void channel.waitSettled().then(() => {
          if (channel.forced) setTimeout(() => abort.abort(new Error('distrojs ssr render timeout')), ABORT_DELAY_MS);
        });

        const produce = (async () => {
          const stream = await runtime.renderToReadableStream(shellElement(h, { ...options, appElement, headTags }), { signal: abort.signal });
          // buffered mode: await allReady before a byte is read — a late-resolving
          // head boundary would otherwise ship as a fallback plus a patch script
          const buffered = stream as ReadableStream & { allReady?: Promise<unknown> };
          if (buffered.allReady) await buffered.allReady;
          return stream;
        })();
        // adapters that cannot abort (preact) hang past the guard — the hard deadline turns
        // that into a rejection the callers degrade to the shell
        let hardTimer: ReturnType<typeof setTimeout>;
        const hardDeadline = new Promise<never>((_, reject) => {
          hardTimer = setTimeout(() => reject(new Error('distrojs ssr render deadline')), HARD_DEADLINE_MS);
        });
        try {
          const stream = await Promise.race([produce, hardDeadline]);
          return new Response(withDoctype(stream), { headers: { 'content-type': 'text/html; charset=utf-8' } });
        } finally {
          clearTimeout(hardTimer!);
          produce.catch(() => {}); // the raced-out branch must not surface as unhandled
        }
      };

      // the declared browser closure: the root's script facet drives the boot;
      // no facet in the provider's manifest → a shell WITHOUT boot scripts (visible SSR markup,
      // no hydration)
      // unified catalog: boot and the envelope slice come from the verdict's snapshot
      const bootOf = (doc: IPage): { boot: IBrowserBoot; slice: TCatalog } => {
        const boot = collectBrowserBoot(doc, catalog);
        if (!boot.scriptEntries && !warnedNoBoot) {
          warnedNoBoot = true;
          console.warn('[distrojs ssr] page root has no script facet — the page ships without boot scripts and will not hydrate');
        }
        return { boot, slice: catalogSlice(doc, catalog) };
      };

      // live page: the doc is an isolate-level constant (env), the collection version keys the cacheId
      if (env?.PAGE && env.PREVIEW !== true) {
        const page = env.PAGE;
        const { boot, slice } = bootOf(page);
        const shellOf = (ssrRendered: boolean): IShellOptions => ({
          envelope: { ...page, hostBase: base, ssrRendered, catalog: slice },
          preview: false,
          boot,
          app: null,
        });
        const linkIds = linkIdsOf(page);
        if (linkIds.length) {
          // SERVER RENDER (effective-ssr): link the closure, render Component into #root.
          // Failures — linking OR rendering — degrade to the empty shell (client renders).
          try {
            const pageMeta = page as { settings?: { versions?: unknown }; reference?: unknown };
            const closure = await (linked ??= linkClosure(runtime, { base, ids: linkIds, versions: pageMeta.settings?.versions, rootRef: pageMeta.reference }));
            // the render helper builds the Component element itself — same-envelope parity plus
            // the per-request head channel on the props
            return await render({
              ...shellOf(closure.app !== null),
              app: closure.app,
            });
          } catch (e) {
            // visible in dev logs — the WHY of a degraded page must not vanish
            console.error('[distrojs ssr] server render failed — degrading to the shell:', e);
            return render(shellOf(false));
          }
        }
        return render(shellOf(false));
      }

      // draft preview: fetched PER REQUEST from the content-private store — a draft
      // mutates under its rev; the token comes from the URL of the original request. Preview is
      // the SAME ssr flow: the verdict composed this isolate with the draft's closure (hashed
      // into the cacheId), so an effective-ssr draft renders its Component here too — WYSIWYG,
      // the preview shows exactly what publish would. The link is still an isolate constant
      // (closure + versions are pinned by the hash); only the DOC is per-request.
      const previewUrl = new URL(request.url);
      const target = parsePreviewToken(previewUrl.searchParams.get('previewToken') ?? '');
      if (!target) {
        return new Response('preview: expected ?previewToken=<page>.<rev>', { status: 400 });
      }
      // the content provider MUST arrive from the composition EXPLICITLY — deriving content
      // addresses from the public base would be a landmine once store connectors are independent
      const contentProvider = parseProviders([env?.CONTENT_PROVIDER])[0];
      if (!contentProvider) {
        return new Response('preview: CONTENT_PROVIDER is not configured', { status: 500 });
      }
      const res = await new ProviderHandle(contentProvider)
        .get(`pages/${target.page}/versions/${target.rev}.json`);
      if (!res.ok) {
        return new Response(`preview: revision ${target.page}/${target.rev} not found`, { status: 404 });
      }
      const stored = (await res.json()) as IPage;
      // an EDITABLE preview (the canvas names the agent it wants) carries that agent as an extra
      // root child — attached to the render copy only, before boot/slice are computed off the doc,
      // so the agent's artifacts enter the browser closure like any other node's. A plain preview
      // URL — the one shared with observers — names nothing and is untouched.
      const bridgeId = requestedEditorBridge(previewUrl, catalog);
      const doc = bridgeId ? withEditorBridge(stored, bridgeId) : stored;
      const { boot: previewBoot, slice: previewSlice } = bootOf(doc); // the DOC is per-request
      const previewShell = (ssrRendered: boolean): IShellOptions => ({
        envelope: { ...doc, hostBase: base, ssrRendered, catalog: previewSlice },
        preview: true, boot: previewBoot, app: null,
      });
      // LINKING follows the composition doc: isolate contents = f(verdict data); nodes of the
      // fresh per-request doc outside the link degrade per-node (failure isolation)
      const composed = env?.PAGE;
      const previewLinkIds = composed ? linkIdsOf(composed) : [];
      if (previewLinkIds.length) {
        try {
          const docMeta = (composed ?? doc) as { settings?: { versions?: unknown }; reference?: unknown };
          const closure = await (linked ??= linkClosure(runtime, { base, ids: previewLinkIds, versions: docMeta.settings?.versions, rootRef: docMeta.reference }));
          return await render({
            ...previewShell(closure.app !== null),
            app: closure.app,
          });
        } catch (e) {
          console.error('[distrojs ssr] preview server render failed — degrading to the shell:', e);
          return render(previewShell(false));
        }
      }
      return render(previewShell(false));
    },
  };
}
