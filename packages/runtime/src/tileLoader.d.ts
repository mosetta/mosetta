// Types for the plain-JS tile loader: @mosetta/runtime ships JS beside .d.ts so consumers
// installing @mosetta/runtime under node_modules can typecheck bootstrap.ts without allowJs.
export interface ILoadedTile {
  reference: string;
  module?: { Component?: unknown } & Record<string, unknown>;
  error?: Error;
}

export interface ITileLoader {
  load(ref: string, providerBase?: string): Promise<ILoadedTile>;
  get(ref: string): ILoadedTile | undefined;
  forget(ref: string): void;
}

export function createTileLoader(
  System: { import(url: string): Promise<{ default?: { Component?: unknown } & Record<string, unknown> }> },
  urlOf: (ref: string, providerBase: string) => string,
): ITileLoader;
