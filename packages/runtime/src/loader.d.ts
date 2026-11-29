import type { IResolverOptions, IRuntimeResolver } from './resolver.js';

export const FACTORY_REGISTRY_GLOBAL: '__mosetta__';
export const LOADER_GLOBAL: '__mosettaLoader__';

export interface IModuleMeta {
  readonly url: string;
  import(specifier: string): Promise<Record<string, unknown>>;
}

export type TModuleFactory = (
  ...args: [
    require: (id: string) => unknown,
    exports: Record<string, unknown>,
    module: { exports: unknown },
    meta: IModuleMeta,
  ]
) => void;

export type TFactoryTuple = readonly [TModuleFactory, readonly string[]];
export type TFactoryRegistry = Record<string, TFactoryTuple>;

export type TScriptLoader = (url: string, integrity?: string) => Promise<void>;
export type TBeforeLoadHook = (id: string, parentUrl?: string) => Promise<void> | void;

export interface IModuleLoaderOptions extends IResolverOptions {
  /** Runtime-provided namespaces keyed by normalized package specifier (SSR singleton substitutions). */
  substitutions?: ReadonlyMap<string, Record<string, unknown>>;
  /** Async script transport (browser `<script>` or file reader in tests); omit for SSR isolates. */
  loadScript?: TScriptLoader;
  /** Optional hook invoked before resolving/loading an entity id (e.g. descriptor discovery outside slice). */
  beforeLoad?: TBeforeLoadHook;
  /** Explicit factory registry override (defaults to `globalThis.__mosetta__`). */
  registry?: TFactoryRegistry;
}

export interface IModuleLoader {
  readonly resolver: IRuntimeResolver;
  resolve(idOrUrl: string, parentUrl?: string): string;
  import(idOrUrl: string, parentUrl?: string, explicitIntegrity?: string): Promise<Record<string, unknown>>;
  setBeforeLoad(fn: TBeforeLoadHook | null): void;
}

export function extractModuleIdFromUrl(url: string): string | null;
export function toEsmNamespace(exp: unknown): Record<string, unknown>;
export function createBrowserScriptLoader(): TScriptLoader;
export function createModuleLoader(opts?: IModuleLoaderOptions): IModuleLoader;
export function bootMosettaScripts(loader: IModuleLoader): void;
