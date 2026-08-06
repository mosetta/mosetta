// Types for the plain-JS resolver: this package ships JS on purpose (node imports it
// untranspiled), so its types live beside it — a consumer in another package must not have to
// declare them again. They used to be an ambient shim inside @distrojs/server, invisible to
// everyone else.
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

export function installResolver(system: unknown, opts?: { base?: string; config?: unknown }): IRuntimeResolver;
