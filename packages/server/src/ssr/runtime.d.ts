// Local declarations for @distrojs/runtime's plain-JS internals (the package ships JS on purpose
// — node code imports it untranspiled). Only the surface the ssr layer consumes.
declare module '@distrojs/runtime/resolver' {
  export interface IRuntimeResolver {
    resolveUrl(id: string, parentUrl?: string): string | null;
    setConfig(cfg: unknown): void;
    readonly shared: Record<string, unknown>;
  }
  export function createResolver(opts?: {
    base?: string;
    config?: unknown;
    warn?: (message: string) => void;
  }): IRuntimeResolver;
}

declare module '@distrojs/runtime/naming' {
  export function normalizeSpecifier(specifier: string): string;
  export function normalizeVersion(version: string): string;
  export function dependencyFullId(specifier: string, version: string): string;
  export function parseDependencyFullId(id: string): { normSpecifier: string; normVersion: string } | null;
  export function isDependencyFullId(id: string): boolean;
}
