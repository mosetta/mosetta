export interface INpmAbbreviatedVersion {
  readonly version: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly bundledDependencies?: readonly string[] | boolean;
  readonly dist?: {
    readonly integrity?: string;
    readonly shasum?: string;
    readonly tarball?: string;
  };
  readonly deprecated?: string;
}

export interface INpmAbbreviatedMetadata {
  readonly name: string;
  readonly 'dist-tags'?: Readonly<Record<string, string>>;
  readonly versions: Readonly<Record<string, INpmAbbreviatedVersion>>;
}

export type TMetadataFetcher = (pkgName: string) => Promise<INpmAbbreviatedMetadata | null>;

export interface ILockResolveOptions {
  readonly packageJson: string;
  readonly existingLock?: string | null;
  readonly fetchMetadata?: TMetadataFetcher;
  readonly registryUrl?: string;
  readonly maxPackages?: number;
}

export type TLockResolveResult
  = | { readonly ok: true; readonly lockYaml: string; readonly packageCount: number; readonly resolved: Readonly<Record<string, string>> }
    | { readonly ok: false; readonly fallback: true; readonly reason: string }
    | { readonly ok: false; readonly fallback: false; readonly error: string };
