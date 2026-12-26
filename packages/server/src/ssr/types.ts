import type { TPageVariants } from '@mosetta/runtime/variants';
import type { ILanguages } from '@mosetta/content/i18n';
import type { IDisabledExtension, TExtensionSlotMap, TRedirectStatus } from '@mosetta/core/internal';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import type { TOverrides } from '../previewOverride';
import type { fullGraphOf, IBrowserBoot, TTileDescriptors } from '../scriptEntries';
import type { IHeadTag } from '../seo';
import type { IBlueprint, IPrivateCaller, IRedirectPolicyEnv } from '../types';
import type { IHeadEntry } from './headChannel';

export type { IPrivateCaller, IRedirectPolicyEnv };

/**
 * What a binding hands the engine: runtime-substituted namespaces and a shell stream renderer.
 */
export interface ISsrBinding {
  readonly substitutions: Readonly<Record<string, unknown>>;
  renderShell(request: IShellRequest): Promise<ReadableStream>;
}

/** The page envelope stamped into `#pageContent` and handed to the server-rendered root. */
export type TMosaicEnvelope = IBlueprint & {
  hostBase: string;
  ssrRendered: boolean;
  readonly variants?: TPageVariants;
  readonly extensions?: TExtensionSlotMap;
  readonly redirectPolicy?: {
    readonly canonicalOrigin?: string | null;
    readonly authOrigin?: string | null;
    readonly allowedOrigins?: readonly string[];
  };
};

/** The per-request head and HTTP response channel carried on the root's props. */
export interface IShellChannel {
  readonly holder?: ILinkedClosure['holder'];
  addToHead(...args: [key: string, tag: string, attributes: Record<string, string>, html?: string]): void;
  beginAction(): void;
  completeAction(): void;
  shipSettings(nodeId: string, settings: Record<string, unknown>): void;
  readonly requestOrigin: string;
  redirect(location: string, status?: TRedirectStatus): void;
  setStatus(status: number): void;
  readonly canonicalOrigin?: string | null;
  readonly authConfigured?: boolean;
  readonly caller?: IPrivateCaller | null;
}

export interface IShellRequest {
  readonly envelope: TMosaicEnvelope;
  readonly preview: boolean;
  readonly boot: IBrowserBoot;
  readonly app: { Component: unknown } | null;
  readonly channel: IShellChannel;
  /** Report recoverable errors before the buffered response reaches the host cache. */
  onError(error: unknown, tile?: string): void;
  waitHead(): Promise<void>;
  headTags(): ReadonlyArray<[string, IHeadEntry]>;
  readonly signal: AbortSignal;
}

/** Snapshot of a code source at composition time: its key (none for the host), base, and catalog entities. */
export interface ITileHostSnapshot {
  readonly key?: string;
  readonly publicBase?: string;
  readonly modules?: readonly unknown[];
}

export interface ISiteLineEnv {
  readonly PROVIDERS?: readonly ITileHostSnapshot[];
  readonly CATALOG_MODULE?: string;
  readonly PAGE?: IBlueprint;
  readonly PREVIEW?: boolean;
  readonly LANGUAGES?: ILanguages;
  readonly CONTENT_PROVIDER?: unknown;
  readonly SITE?: boolean;
  readonly DISABLED_NAMESPACES?: readonly string[];
  readonly DISABLED_EXTENSIONS?: readonly IDisabledExtension[];
  readonly OVERRIDES?: TOverrides;
  readonly LOOK?: string;
  readonly COMPOSED?: readonly string[];
  readonly SITE_ENGINE?: string;
  readonly TELEMETRY?: { emit(events: readonly ITelemetryEvent[]): Promise<void> | void } | null;
  readonly REDIRECT_POLICY?: IRedirectPolicyEnv | null;
  readonly PRIVATE_CALLER?: IPrivateCaller | null;
}

export interface IRootRenderer {
  fetch(request: Request, env?: ISiteLineEnv): Promise<Response>;
}

/** The ILoadedTile shape the client's `useTile` consumes (module or error — never throws on load). */
export interface IHeldModule {
  readonly reference: string;
  readonly module?: unknown;
  readonly error?: Error;
}

export interface ILinkedClosure {
  readonly holder: { getModule(ref: string): IHeldModule | undefined };
  readonly app: { Component: unknown } | null;
}

/** The isolate's catalog, its full dependency graph, and where each entity's code lies. */
export interface ILineTileDescriptor {
  readonly catalog: TTileDescriptors;
  readonly graph: ReturnType<typeof fullGraphOf>;
  readonly tileHostBases: Readonly<Record<string, string>>;
  readonly baseOf: (id: string) => string | undefined;
  readonly baseOfNamespace: (namespace: string) => string | undefined;
}

export interface IShellOptions {
  readonly holder?: ILinkedClosure['holder'];
  readonly envelope: TMosaicEnvelope;
  readonly preview: boolean;
  readonly degraded?: boolean;
  readonly matchedRoute?: string;
  readonly matchedPage?: string;
  readonly seo?: readonly IHeadTag[];
  readonly boot: IBrowserBoot;
  readonly app: { Component: unknown } | null;
  readonly env?: ISiteLineEnv;
}
