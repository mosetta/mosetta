import type { ITileDescriptorLike } from './models/tileHosts';

export declare const STORE_INDEX_KEY: 'index.json';
export declare const DEPS_INDEX_KEY: 'deps/index.json';
export declare const RELEASE_MANIFEST_NAME: 'manifest.json';

export interface IStoreIndexPalette {
  readonly latest: string;
  readonly versions: readonly string[];
  readonly title?: string;
  readonly description?: string;
  readonly icon?: string;
  readonly cover?: string;
  readonly doc?: string;
  readonly source?: string;
  readonly changes?: string;
  readonly base?: boolean;
  readonly internal?: boolean;
  readonly service?: { readonly grant: readonly string[] };
  readonly workbench?: Readonly<Record<string, string>>;
  readonly permissions?: readonly unknown[];
}

export interface IStoreIndexPrefab {
  readonly id: string;
  readonly reference: {
    readonly namespace: string;
    readonly name: string;
    readonly type: 'prefab';
    readonly version: string;
  };
}

export interface IStoreIndex {
  readonly version: 1;
  readonly palettes: Readonly<Record<string, IStoreIndexPalette>>;
  readonly prefabs?: Readonly<Record<string, IStoreIndexPrefab>>;
}

export interface IReleaseManifest<T extends ITileDescriptorLike = ITileDescriptorLike> {
  readonly version: 1;
  readonly pkg: string;
  readonly release: string;
  readonly entities: readonly T[];
}

export interface IDepsIndex<T extends ITileDescriptorLike = ITileDescriptorLike> {
  readonly version: 1;
  readonly entries: Readonly<Record<string, T>>;
}

export declare function releaseManifestKeyOf(pkg: string, version: string): string;
export declare function parseReleaseManifestKey(key: string): { readonly pkg: string; readonly version: string } | null;
export declare function draftFolderOf(pkg: string, draftId: string): string;
export declare function draftManifestKeyOf(pkg: string, draftId: string): string;
export declare function compareSemverStrings(a: string, b: string): number;
export declare function stripHeavyFields<T extends Record<string, unknown>>(
  descriptor: T,
  options?: { readonly hasEditor?: boolean; readonly previewSize?: unknown },
): Record<string, unknown>;
export declare function buildSideCatalog<T extends ITileDescriptorLike = ITileDescriptorLike>(
  entities: readonly T[],
  options?: { readonly includeDeps?: boolean; readonly extraDeps?: Readonly<Record<string, T>> | null },
): {
  readonly index: IStoreIndex;
  readonly depsIndex: IDepsIndex<T> | null;
  readonly manifests: Map<string, IReleaseManifest<T>>;
};
export declare function parseStoreIndex(raw: unknown): IStoreIndex | null;
export declare function parseReleaseManifest<T extends ITileDescriptorLike = ITileDescriptorLike>(raw: unknown): IReleaseManifest<T> | null;
export declare function parseDepsIndex<T extends ITileDescriptorLike = ITileDescriptorLike>(raw: unknown): IDepsIndex<T> | null;
export declare function mergeStoreIndex(existing: IStoreIndex | null | undefined, incoming: IStoreIndex | null | undefined): IStoreIndex;
export declare function mergeDepsIndex<T extends ITileDescriptorLike = ITileDescriptorLike>(
  existing: IDepsIndex<T> | null | undefined,
  freshEntries: Readonly<Record<string, T>> | null | undefined,
): IDepsIndex<T>;
export declare function releasedIdsFromIndexes(
  storeIndex: IStoreIndex | null | undefined,
  depsIndex: IDepsIndex | null | undefined,
): Set<string>;
export declare function extractPackageVersionsFromRefs(refs: Iterable<string> | null | undefined): Map<string, Set<string>>;
export declare function isPaletteAllowedKey(pkg: string, key: string, mode?: 'release' | 'draft' | 'sources'): boolean;
