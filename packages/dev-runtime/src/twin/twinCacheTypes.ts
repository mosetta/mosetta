// Type definitions for the immutable SHA-256 local site twin cache (`~/.mosetta/cache/`).

export interface ICachedFileEntry {
  readonly key: string;
  readonly sha256: string;
  readonly sri: string;
  readonly size: number;
  readonly contentType: string;
}

export interface ICachedPaletteRelease {
  readonly format: 1;
  readonly palette: string;
  readonly version: string;
  readonly source: string;
  readonly sourceUrl: string;
  readonly integrity: string;
  readonly cachedAt: string;
  readonly hasPrivateCode: boolean;
  readonly hasSitePages: boolean;
  readonly files: Readonly<Record<string, ICachedFileEntry>>;
}

export interface ICachedSitePageRecord {
  readonly kind: 'pages' | 'prefabs';
  readonly name: string;
  readonly scopeId: string;
  readonly locked?: boolean;
  readonly rev: number;
  readonly doc: Record<string, unknown>;
}

export interface ICachedSiteMediaRecord {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly sha256?: string;
  readonly contentType: string;
  readonly name?: string;
  readonly size?: number;
  readonly scopeId: string;
  readonly isPublic: boolean;
  readonly publicUrl?: string;
}

export interface ICachedSiteTwinSnapshot {
  readonly format: 1;
  readonly siteOrigin: string;
  readonly subdomain: string;
  readonly namespace: string;
  readonly platformOrigin: string | null;
  readonly apiOrigin: string | null;
  readonly fetchedAt: string;
  readonly disabledDistributions: readonly string[];
  readonly palettes: readonly {
    readonly palette: string;
    readonly version: string;
    readonly source: string;
    readonly sourceUrl: string;
    readonly integrity: string;
  }[];
  readonly servedServices: readonly {
    readonly brand: string;
    readonly publisher: string;
    readonly version?: string;
  }[];
  readonly declaredSecrets: readonly {
    readonly scope: string;
    readonly name: string;
  }[];
  readonly pages: readonly ICachedSitePageRecord[];
  readonly prefabs: readonly ICachedSitePageRecord[];
  readonly media: readonly ICachedSiteMediaRecord[];
  readonly mediaBase: string;
  readonly config?: Record<string, unknown>;
}

export interface ICachedMediaBlob {
  readonly sha256: string;
  readonly contentType: string;
  readonly size: number;
  readonly isPublic: boolean;
  readonly scopeId: string;
  readonly bytes: Uint8Array;
}

export interface IPutCachedMediaOptions {
  readonly contentType: string;
  readonly isPublic: boolean;
  readonly scopeId: string;
  readonly expectedSha256?: string;
  readonly bytes: Uint8Array;
}
