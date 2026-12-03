// Types for the plain-JS resolver: this package ships JS on purpose (node imports it
// untranspiled), so its types live beside it — a consumer in another package must not have to
// declare them again. They used to be an ambient shim inside @mosetta/server, invisible to
// everyone else.
export interface IResolvedDependency {
  readonly target: string;
  readonly url: string;
  readonly integrity: string | undefined;
}

export interface IRuntimeResolver {
  resolve(id: string, parentUrl?: string): IResolvedDependency | null;
  resolveUrl(id: string, parentUrl?: string): string | null;
  setConfig(cfg: unknown): void;
  readonly shared: Record<string, unknown>;
}

export interface IResolverOptions {
  base?: string;
  config?: unknown;
  warn?: (message: string) => void;
  /** the artifact's integrity when known — the url is then content-addressed (`?v=`) */
  integrityOf?: (id: string) => string | undefined;
  /** the base of the code source the catalog places the id with; undefined — the default rules */
  baseOf?: (id: string) => string | undefined;
}

export function createResolver(opts?: IResolverOptions): IRuntimeResolver;

/** the url-safe version token of an integrity (`sha256-…`); null without one */
export function versionTokenOf(integrity: string | undefined | null): string | null;

/** `url` addressed by its content: `?v=<token>` appended when the integrity is known */
export function versionedUrl(url: string, integrity: string | undefined | null): string;

/** Inspect a module or runtime URL and return `{ id, root }` or `null`. */
export function extractModuleMatch(url: string): { readonly id: string; readonly root: string } | null;
