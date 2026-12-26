// Shared interfaces, constants, and media/content-type helpers for the local Node dev server.
import type { IContentEnv } from '@mosetta/server/devContent';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IRenderEnv, IWorkerLoader } from '@mosetta/server/types';
import type { IStoreConnector } from '@mosetta/stores';
import type { ILocalPalettePlatform } from '@mosetta/host-platform/dev-palettes';
import type { DevLogBuffer } from './devLogBuffer';
import type { IDevContentEnv } from './devContent';
import type { IDevSecretsEnv } from './devSecrets';
import type { IFetcher } from './diskFetcher';
import type { IDevLoaderOptions } from './devServerLoader';
import type { INodeWorkerLoaderOptions } from './isolateLoader';
import type { IMemoryBuildStore } from './memoryBuildStore';
import type { TMemoryFileInit } from './memoryFetcher';
import type { SandboxStageStore } from './sandbox/sandboxStage';
import type { DevTwinRuntime } from './twin/twinRuntime';

/** The one project a dev host serves — its database's name in `.mosetta/database/`. */
export const DEV_PROJECT = 'dev';
export const DEFAULT_DEV_RUNTIME_ORIGIN = 'http://dev.mosetta.local';

export const PING_PATH = '/__mosetta_ping__';
export const S3_PREFIX = '/__mosetta_s3__/';
export const CONTENT_PUBLIC_PREFIX = '/__mosetta__/';
export const CONTENT_PRIVATE_PREFIX = '/__mosetta__/content/';
export const RELOAD_PATH = '/__mosetta__/reload';
export const TELEMETRY_PATH = '/__mosetta__/logs';
export const TELEMETRY_BEACON_PATH = '/__mosetta__/t';
export const STATUS_PATH = '/__mosetta_dev__/status.json';
export const PROVIDERS_PATH = '/__mosetta__/providers';
export const PRIVATE_PREFIX = '/private/';
export const CURRENT = 'current';

export const CORS: Readonly<Record<string, string>> = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
});

export const DEV_CALLER = JSON.stringify({
  id: 'developer',
  via: 'dev',
  login: 'developer',
  may: [{ projectId: 'dev', permission: '*', scopeId: 'common' }],
});

const CTYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8',
};

export const MEDIA_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export const ctypeOf = (key: string): string => CTYPES[key.slice(key.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
export const isLoopback = (url: URL): boolean => LOOPBACK_HOSTS.has(url.hostname);
export const isWriteMethod = (method: string): boolean => method === 'PUT' || method === 'DELETE' || method === 'POST';

export interface IDevEnv extends IRenderEnv, IContentEnv, IDevContentEnv, IDevSecretsEnv {
  readonly FILES?: IFetcher;
  readonly PROVIDER?: { readonly origin: string; fetch(request: Request): Promise<Response> };
  readonly BUILD_STORE?: IMemoryBuildStore;
  readonly PROVIDERS?: string;
  readonly MEDIA?: IFetcher;
  readonly DEV_ARCHIVE_MEDIA?: IFetcher;
  readonly DEV_PALETTES?: ILocalPalettePlatform;
  readonly DEV_SANDBOX?: boolean;
  readonly DEV_TWIN?: DevTwinRuntime;
}

export interface IDevContentProfileConfig {
  readonly root: string;
  readonly bootstrap: string;
  readonly expiresAtMs: number;
  readonly stateDir: string;
}

interface IDevExecutionOptions extends Pick<IDevLoaderOptions, 'engine' | 'createLoader' | 'limits' | 'onLimitViolation'> {
  /** An injected loader takes precedence and remains caller-owned. */
  readonly loader?: IWorkerLoader;
  readonly loaderOptions?: Omit<INodeWorkerLoaderOptions, 'limits'>;
}

export interface IDevRuntimeOptions extends IDevExecutionOptions {
  readonly origin?: string;
  readonly providerOrigin?: string;
  readonly staticDir?: string;
  readonly buildStore?: IMemoryBuildStore;
  readonly appRoot: string;
  readonly contentRoot?: string;
  readonly databaseDir?: string;
  readonly providersJson?: string;
  readonly contentProfile?: IDevContentProfileConfig | null;
  readonly sandbox?: boolean;
  readonly twin?: DevTwinRuntime;
  readonly publicFetch?: (request: Request) => Promise<Response>;
  readonly log?: (line: string) => void;
}

export interface IDevRuntimeHandle {
  readonly origin: string;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

export interface IMemoryDevRuntimeOptions extends IDevExecutionOptions {
  readonly files?: TMemoryFileInit;
  readonly buildStore?: IMemoryBuildStore;
  readonly content?: TMemoryFileInit;
  /** In-process transport for a provider with its own distinct origin. */
  readonly providerFetch?: (request: Request) => Promise<Response>;
  readonly appRoot?: string;
  readonly origin?: string;
  readonly providerOrigin?: string;
  readonly providersJson?: string;
  readonly contentProfile?: (Omit<IDevContentProfileConfig, 'stateDir'> & { readonly stateDir?: string }) | null;
  readonly sandbox?: boolean;
  readonly maxWarmIsolates?: number;
  readonly log?: (line: string) => void;
}

export interface IMemoryDevRuntimeHandle extends IDevRuntimeHandle {
  readonly buildStore: IMemoryBuildStore;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly content: Map<string, Uint8Array>;
}

export interface IDevServerOptions extends Omit<IDevRuntimeOptions, 'origin' | 'loader'> {
  readonly port: number;
  /** Build the registry after listen(0) has assigned the public loopback origin. */
  readonly providersForOrigin?: (origin: string) => string;
  readonly host?: string;
  readonly loader: IWorkerLoader;
}

export interface IDevServerHandle {
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

export interface IDevKey {
  readonly secret: string;
  readonly write: boolean;
}

export interface IParsedRegistry {
  readonly raw: string;
  readonly providers: IStoreConnector[];
  readonly keys: Map<string, IDevKey>;
}

export interface IDevTelemetryState {
  readonly store: DevLogBuffer;
  readonly secret: string;
}

export interface IDevRuntimeState {
  worker: FactoryGate | null;
  paletteKey?: string;
  registry: IParsedRegistry | null;
  localFetch: typeof fetch;
  ctx?: IHostContext;
  shutdownSignal?: AbortSignal;
  dispatch?: (request: Request) => Promise<Response>;
  telemetry?: IDevTelemetryState;
  sandboxStages?: SandboxStageStore;
}

export interface IDevRuntimeFetchers {
  readonly files: IFetcher;
  readonly pages: IFetcher;
  readonly prefabs: IFetcher;
  readonly media: IFetcher;
  readonly app: IFetcher;
  readonly secrets: IFetcher;
}
