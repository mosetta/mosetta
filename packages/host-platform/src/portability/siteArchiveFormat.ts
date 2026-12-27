import { Errors } from '@mosetta/core';
import { contentBlobDigest } from '@mosetta/content/manifest';
import { BackupIntegrityError } from './errors';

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

const JSON_DECODER = new TextDecoder('utf-8', { fatal: true });

/** Decodes JSON from a site archive and converts syntax/UTF-8 errors into 422 integrity failures. */
export function parseArchiveJson(input: string | Uint8Array, message: string): unknown {
  try {
    return JSON.parse(typeof input === 'string' ? input : JSON_DECODER.decode(input)) as unknown;
  } catch (caught) {
    // fallback: malformed UTF-8 or JSON inside an archive is an integrity failure (422), not a 500 server error.
    throw new BackupIntegrityError(message, { parentError: Errors.toError(caught) });
  }
}
