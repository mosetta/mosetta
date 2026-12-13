import { contentBlobDigest } from '@mosetta/content/manifest';

export const LEGACY_SITE_ARCHIVE_FORMAT = 'mosetta-site-v1' as const;
export const SITE_ARCHIVE_FORMAT = 'mosetta-site-v2' as const;

export interface ISiteArchiveFileRecord {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly contentType?: string;
}

export interface ISiteArchiveManifest {
  readonly format: typeof SITE_ARCHIVE_FORMAT | typeof LEGACY_SITE_ARCHIVE_FORMAT;
  readonly exportedAt: string;
  readonly projectId: string;
  readonly subdomain: string;
  readonly namespace: string;
  readonly palettes: readonly string[];
  readonly hasAppDatabase: boolean;
  readonly hasEditorState?: boolean;
  readonly files: readonly ISiteArchiveFileRecord[];
}

export const sha256Hex = contentBlobDigest;
