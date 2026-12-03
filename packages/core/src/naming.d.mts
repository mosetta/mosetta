export type TTileFacet =
  | 'component'
  | 'editor'
  | 'server'
  | 'script'
  | 'styles'
  | 'settings'
  | 'events'
  | 'prefab'
  | 'ssr'
  | 'doc'
  | 'distribution';

export interface IParsedPackageName {
  readonly scope: string | null;
  readonly name: string;
  readonly full: string;
}

export interface IParsedTileId {
  readonly pkg: string;
  readonly version: string;
  readonly tile: string;
  readonly facet: TTileFacet;
}

export interface IParsedDepId {
  readonly pkg: string;
  readonly version: string;
  readonly subpath: string | null;
  readonly specifier: string;
}

export interface IParsedDepArtifact {
  readonly pkg: string;
  readonly version: string;
  readonly subpath: string | null;
  readonly specifier: string;
  readonly id: string;
  readonly ext: string;
}

export interface IParsedPrefabRef {
  readonly pkg: string;
  readonly name: string;
}

export interface IParsedDraftId {
  readonly pkg: string;
  readonly draft: string;
}

export interface ITileIdInput {
  readonly pkg: string;
  readonly version: string;
  readonly tile: string;
  readonly facet: TTileFacet;
}

export interface IBlueprintRefInput {
  readonly pkg: string;
  readonly version: string;
  readonly tile: string;
  readonly facet?: TTileFacet;
}

export interface IParsedTileArtifact {
  readonly pkg: string;
  readonly version: string;
  readonly tile: string;
  readonly tileBase: string;
  readonly facet: TTileFacet;
  readonly id: string;
  readonly ext: string;
}

export const PACKAGE_NAME_RE: RegExp;
export const TILE_FACETS: ReadonlySet<TTileFacet>;
export const DISTRIBUTION_TILE_NAME: '__palette__';

export function parsePackageName(input: string): IParsedPackageName | null;
export function isValidPackageName(input: string): boolean;

export function formatTileId(input: ITileIdInput): string;
export function parseTileId(id: string): IParsedTileId | null;
export function formatDistributionId(pkg: string, version: string): string;

export function formatDepId(specifier: string, version: string): string;
export function parseDepId(id: string): IParsedDepId | null;
export function isDepId(id: string): boolean;
export function depCdnPath(dep: string | IParsedDepId): string | null;
export function parseDepArtifactPath(artifactPath: string): IParsedDepArtifact | null;
export function canonicalDepSpecifier(specifierOrParsed: string | IParsedDepId): string;
export function depAliasesOf(id: string): string[];

export function formatBlueprintRef(input: IBlueprintRefInput): string;
export function parseBlueprintRef(ref: string): IParsedTileId | null;

export function formatPrefabRef(pkg: string, name: string): string;
export function parsePrefabRef(ref: string): IParsedPrefabRef | null;

export function formatDraftId(pkg: string, draft: string): string;
export function parseDraftId(id: string): IParsedDraftId | null;

export function isModuleUrl(idOrUrl: string): boolean;
export function packageOfId(id: string): string | null;
export function cssScopeClass(idOrRef: string | IBlueprintRefInput): string;

export function tileBaseOf(tile: string): string;
export function tileCssFilename(tile: string, facet?: TTileFacet): string;
export function tileArtifactFilename(tile: string, facet: TTileFacet, ext?: string): string;
export function tileArtifactPath(idOrRef: string | IBlueprintRefInput, ext?: string): string | null;
export function entityArtifactPath(id: string, ext?: string): string | null;
export function parseTileArtifactPath(artifactPath: string): IParsedTileArtifact | null;
