import { SingleDiToken } from '@mosetta/di';
import type { DiContainer, TConstructable } from '@mosetta/di';
import type { ITelemetry } from '@mosetta/telemetry-core';
import { ILoadedTile } from './tile';
import type { ISsrRenderChannel } from './headWriter';

export interface ITilesHolder {
  // sync accessor for an already-loaded module (its failure, if any, travels in ILoadedTile.error)
  getModule(moduleId: string): ILoadedTile;
  // unified safe loader — always resolves to an ILoadedTile ({module} or {error}); used for dynamic/lazy
  // loads on top of the same mechanism the initial bootstrap uses. Optional: a holder may be preload-only.
  loadModule?(moduleId: string, providerBase?: string): Promise<ILoadedTile>;
  /**
   * The realm made ready for another page's tree: its catalog slice joined, the css
   * of its eager closure in place, its modules loaded. The browser bootstrap's holder has it;
   * the server's twin and a host's do not — no client-side move happens there.
   */
  prepare?(tree: object): Promise<void>;
}

export const TILES_HOLDER_TOKEN = new SingleDiToken<ITilesHolder>('@mosetta/runtime/tiles-holder');

/**
 * The HOST application's own container, when this application was MOUNTED by one
 * (IMountOptions.parentDi); null for a page's own boot. The Unity-editor door: a mount is
 * same-realm by construction (it takes a live DOM element), tokens are STRING-keyed with
 * duck-typed guards (a foreign copy of the di package reads a foreign container fine), and
 * in-realm "isolation" was only ever a convention — the enforced boundary is the realm (the
 * canvas iframe). So editor-time code gets the parent environment whole, and what a host means
 * to EXPOSE it registers in its own container under a named token (the settings draft).
 */
export const PARENT_DI_TOKEN = new SingleDiToken<DiContainer | null>('@mosetta/runtime/parent-di');

// The per-request ssr render channel AS DATA: createAppContainer always registers it
// (null in the browser) so lazily-wired slices (useServerAction) can flip their server wiring
// without the ROOT knowing about any optional feature. Zero feature code lives behind this token.
export const SSR_RENDER_CHANNEL_TOKEN = new SingleDiToken<ISsrRenderChannel | null>('@mosetta/runtime/ssr-render-channel');

/** a whole preview realm — the canvas iframe, marked by its shell before bootstrap */
export const FULL_APP_PREVIEW = 'fullApp';

/** one mounted specimen — the palette's bubble (and the future storybook) */
export const PALETTE_PREVIEW = 'palette';

export type TPreviewType = typeof FULL_APP_PREVIEW | typeof PALETTE_PREVIEW;

/**
 * A host's word that the application it mounts is a SPECIMEN — a typed MOUNT OPTION
 * (IMountOptions.preview), deliberately NOT a host contract: `host` is the bridge for data
 * addressed to the hosted MODULES (read via HOST_CONTRACTS_TOKEN), while this is addressed to
 * the CONTAINER — the type feeds PREVIEW_TYPE_TOKEN, and the services are DI classes no module
 * may ever read as data.
 */
export interface IMountPreview {
  readonly type: TPreviewType;
  /**
   * DI services that make the specimen's environment REAL ENOUGH for the live component to
   * render (a seeded editing session, a canned data source) — registered into the specimen's
   * container before anything renders. The preview stays the real component; these arrange its
   * world, never its markup.
   */
  readonly services?: readonly TConstructable[];
}

/**
 * Previewness as a CONTAINER fact, not a flag smuggled through markup: createAppContainer
 * computes it once per application — the mount option wins (it speaks about this one mounted
 * specimen), the realm mark `__mosettaPreview` covers the whole preview iframe, and everything
 * else is an ordinary live application (null).
 */
export const PREVIEW_TYPE_TOKEN = new SingleDiToken<TPreviewType | null>('@mosetta/runtime/preview-type');

/** Unified telemetry handle for component/script tiles (NOOP_TELEMETRY when the host disables telemetry). */
export const TELEMETRY_TOKEN = new SingleDiToken<ITelemetry>('@mosetta/runtime/telemetry');
export type { ITelemetry };

/** Reactive context store exposed on a guest tile's `BlockScope` by `<ExtensionSlot>`. */
export interface IExtensionContextStore {
  snapshot(): unknown;
  subscribe(listener: () => void): () => void;
}

/** Scoped DI token read by `useExtensionContext()` inside a guest tile rendered in `<ExtensionSlot>`. */
export const EXTENSION_CONTEXT_TOKEN = new SingleDiToken<IExtensionContextStore>('@mosetta/runtime/extension-context');

/** Optional DI transport override for `useExtensionPoint()` (defaults to browser `fetch`). */
export interface IExtensionPointClient {
  query(options: {
    readonly point: string;
    readonly input: unknown;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }>;
}

/** DI token allowing tests or custom hosts to override the `useExtensionPoint` HTTP client. */
export const EXTENSION_POINT_CLIENT_TOKEN = new SingleDiToken<IExtensionPointClient>('@mosetta/runtime/extension-point-client');
