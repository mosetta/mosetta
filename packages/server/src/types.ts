// Core abstractions of the render runtime (OOP: interfaces + classes). Web API only — no node/react.

// A page is a routed module tree; the renderer treats it as opaque JSON (pattern drives routing).
export interface IBlueprint {
  readonly pattern?: string;
  readonly [key: string]: unknown;
}

// Worker Loader binding: dynamically instantiates an isolate from code presented at runtime.
// A wasm asset travels as a DECLARED module of the set — runtime wasm compilation is forbidden
// in workerd, so a string (ESM source) and { wasm } are the only module forms.
export interface IWasmModule {
  readonly wasm: ArrayBuffer;
}
/** what a worker's module map holds: ES module source, or a wasm module */
export type TWorkerModule = string | IWasmModule;
export interface IWorkerCode {
  readonly compatibilityDate?: string;
  readonly compatibilityFlags?: readonly string[];
  readonly mainModule: string;
  readonly modules: Record<string, TWorkerModule>;
  readonly env?: Record<string, unknown>;
  /** where the isolate's own `fetch` goes — a Fetcher the host gives; absent: the network */
  readonly globalOutbound?: unknown;
}
export interface IWorkerStub {
  getEntrypoint(name?: string, options?: { readonly props: Record<string, unknown> }): { fetch(request: Request): Promise<Response> };
}
export interface IWorkerLoader {
  /** True only when the host enforces the requested lifetime; false for legacy native loaders. */
  readonly supportsContextPolicy?: boolean;
  /** Optional host diagnostic, read once after dispatch. Never supplied by guest headers. */
  takeAdmission?(request: Request): string | undefined;
  get(name: string, factory: () => IWorkerCode | Promise<IWorkerCode>): IWorkerStub;
  load?(code: IWorkerCode): IWorkerStub;
}

// Worker env (bindings). DEFAULT_PROVIDER_ORIGIN: the app's provider when no trusted-layer headers
// arrive (dev / single-app installs); LOADER: Worker Loader binding — the thin runner
// composes EVERY isolate (router, monoliths, ssr) with it, absent → 501; PROVIDERS: the explicit
// registry (JSON text: IStoreConnector[] with credentials) for the default origin — prod installs
// name their stores here, dev derives them by the single-origin formula when it is absent.
export interface IRedirectPolicyEnv {
  readonly canonicalOrigin?: string | null;
  readonly authOrigin?: string | null;
  readonly allowedOrigins?: readonly string[];
  readonly authConfigured?: boolean;
}

export interface IPrivateCaller {
  readonly id: string;
  readonly via?: string;
  readonly login?: string;
  readonly may?: readonly unknown[];
}

/** A page name or a version-independent action ID resolved by the factory. */
export interface IRuntimeContextTarget {
  readonly kind: 'ssr' | 'action';
  readonly id: string;
}

export interface IRenderEnv {
  /** The host owns policy and scope. Never take either from guest code or a request header. */
  readonly runtimeContext?: (target?: IRuntimeContextTarget) => Promise<{
    readonly policy: 'isolated' | 'reusable';
    readonly revision: number;
    readonly handlerRevision?: number;
    readonly projectScope?: string;
  }>;
  /** Trusted host input. Both are used only for routes declaring variants. */
  readonly VARIANT_SECRET?: string;
  readonly variantSubject?: () => Promise<string | undefined>;
  /** Trusted host redirect allowlist & canonical/auth origins for SSR redirects. */
  readonly redirectPolicy?: IRedirectPolicyEnv | null;
  /** Lazy verified caller lookup invoked only for `private: true` site SSR renders. */
  readonly privateIdentity?: () => Promise<IPrivateCaller | null>;
  readonly DEFAULT_PROVIDER_ORIGIN?: string;
  readonly LOADER?: IWorkerLoader;
  readonly PROVIDERS?: string;
}

/**
 * A cache of rendered responses keyed by URL — the Web Cache API shape (`caches.default` on
 * Cloudflare, workerd's cache service, or an in-memory double in tests). The runner stores a
 * page render under a key that carries the REVISION, so a publish never has to purge anything:
 * the next publish names a new revision and the old entries simply age out.
 */
export interface IResponseCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  /** Optional conditional lookup that can answer `304 Not Modified` from metadata without reading the body. */
  matchConditional?(request: Request, ifNoneMatch: string): Promise<Response | undefined>;
}

export interface IRenderOptions {
  readonly providerOrigin: string; // '' → relative paths (portable static); otherwise an origin
  /** preview shell (editor's canvas iframe): marks the realm so useIsPreviewMode() is true inside */
  readonly preview?: boolean;
  /**
   * The provider's unified entity catalog (`modules.json` as is: an array of descriptors or a
   * map) — the shell builds boot tags, preload hints, and styles from it, and puts the page's
   * closure slice into the envelope. Absent → the corresponding tags are simply not emitted
   * (a root without a script facet in the catalog ships without boot scripts).
   */
  readonly catalog?: unknown;
}

// Source of pages (data access). dev/SSR: HTTP provider / S3; loads the whole collection.
export interface IPagesRepository {
  getAll(): Promise<readonly IBlueprint[]>;
}

// Maps a request path to a page (routing strategy). Exact pattern now; parametric later.
export interface IRouter {
  resolve(pages: readonly IBlueprint[], path: string): IBlueprint | null;
}

// Turns a page into HTML. SPA shell now; SSR (content) later.
export interface IPageRenderer {
  render(page: IBlueprint, options: IRenderOptions): string;
}
