import { Errors } from '@mosetta/core';
import { gunzip, parseTar } from '@mosetta/tar';
import { safeStoreKey } from '@mosetta/stores';
import { BackupIntegrityError } from './errors';
import { LEGACY_SITE_ARCHIVE_FORMAT, parseArchiveJson, SITE_ARCHIVE_FORMAT, sha256Hex } from './siteArchiveFormat';
import type { ISiteArchiveManifest } from './siteArchiveFormat';
import { SITE_MEMORY_PATH } from './siteArchiveMemory';
import { SITE_REGISTRY_PATH, SiteRegistryState } from './siteRegistryState';
import type { ISiteStateRecord } from './siteRegistryState';

export const SITE_ARCHIVE_MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
export const SITE_ARCHIVE_MAX_ENTRIES = 10_000;

export function assertProjectId(id: string): void {
  // The SQL namespace allocator lowercases and replaces punctuation. Reject IDs that would change.
  if (typeof id !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(id)) {
    throw new BackupIntegrityError('Site archive needs a canonical project ID');
  }
}

export function assertArchivePath(path: string): void {
  if (path === 'db/app.sql' || path === SITE_REGISTRY_PATH || path === SITE_MEMORY_PATH) return;
  const prefix = typeof path === 'string' && ['content/', 'media/'].find((p) => path.startsWith(p));
  if (prefix) {
    const key = path.slice(prefix.length);
    try {
      safeStoreKey(key);
      if (!key.startsWith('__mosetta_media__/staging/')) return;
    } catch {
      // safe: convert the rejected store key into an archive integrity failure below.
    }
  }
  throw new BackupIntegrityError('Site archive contains an invalid object path');
}

function readManifest(byName: Map<string, Uint8Array>): ISiteArchiveManifest {
  const manifestRaw = byName.get('manifest.json');
  if (!manifestRaw) {
    throw new BackupIntegrityError('Site archive is missing manifest.json');
  }
  const manifest = parseArchiveJson(manifestRaw, 'Site archive manifest.json is not valid JSON') as ISiteArchiveManifest | null;
  if (!manifest || (manifest.format !== SITE_ARCHIVE_FORMAT && manifest.format !== LEGACY_SITE_ARCHIVE_FORMAT) || !Array.isArray(manifest.files)) {
    throw new BackupIntegrityError('Unsupported site archive manifest');
  }

  return manifest;
}

function verifyDeclared(manifest: ISiteArchiveManifest, byName: Map<string, Uint8Array>): void {
  const declared = new Set<string>();
  for (const rec of manifest.files) {
    assertArchivePath(rec?.path);
    if (declared.has(rec.path)) throw new BackupIntegrityError('Duplicate path in site archive manifest');
    declared.add(rec.path);
    if (rec.contentType !== undefined) {
      if (typeof rec.contentType !== 'string' || rec.contentType.length > 255 || !/^[\x20-\x7e]+$/.test(rec.contentType)) {
        throw new BackupIntegrityError('Invalid content type in site archive');
      }
    }
    const data = byName.get(rec.path);
    if (!data) throw new BackupIntegrityError(`Site archive missing file "${rec.path}"`);
    if (data.byteLength !== rec.bytes || sha256Hex(data) !== rec.sha256) {
      throw new BackupIntegrityError(`Site archive SHA-256 mismatch for "${rec.path}"`);
    }
  }
  const editor = declared.has(SITE_REGISTRY_PATH);
  const editorMatches = manifest.format === SITE_ARCHIVE_FORMAT ? manifest.hasEditorState === editor : !editor;
  if (!editorMatches || declared.size !== byName.size - 1 || manifest.hasAppDatabase !== declared.has('db/app.sql')) {
    throw new BackupIntegrityError('Site archive contents do not match its manifest');
  }
}

function readRegistry(input: Uint8Array | undefined): SiteRegistryState | null {
  if (!input) return null;
  const payload = parseArchiveJson(input, 'Site archive registry/site.json is not valid JSON') as { version: number; records: ISiteStateRecord[] } | null;
  if (payload?.version !== 1) throw new BackupIntegrityError('Unsupported site registry format');
  return new SiteRegistryState(payload.records);
}

export async function verifySiteArchive(archiveBytes: Uint8Array, selected: string | undefined, mediaBytesMatchType: (bytes: Uint8Array, type: string) => boolean): Promise<{
  byName: Map<string, Uint8Array>; manifest: ISiteArchiveManifest; targetProjectId: string; state: SiteRegistryState | null;
}> {
  let entries: ReturnType<typeof parseTar>;
  try {
    const tarBytes = await gunzip(archiveBytes, { maxBytes: SITE_ARCHIVE_MAX_UNCOMPRESSED_BYTES });
    entries = parseTar(tarBytes, { maxEntries: SITE_ARCHIVE_MAX_ENTRIES, maxTotalBytes: SITE_ARCHIVE_MAX_UNCOMPRESSED_BYTES });
  } catch (caught) {
    // fallback: malformed gzip/tar streams or archive-limit violations are integrity errors (422), not 500 server failures.
    const err = Errors.toError(caught);
    const message = err.message.includes('exceeds maximum')
      ? `Site archive exceeds allowed limits: ${err.message}`
      : 'Site archive is not a valid .tar.gz archive';
    throw new BackupIntegrityError(message, { parentError: err });
  }
  const byName = new Map<string, Uint8Array>();
  for (const { name, data } of entries) {
    if (name !== 'manifest.json') assertArchivePath(name);
    if (byName.has(name)) throw new BackupIntegrityError('Site archive contains duplicate file names');
    byName.set(name, data);
  }

  const manifest = readManifest(byName);
  assertProjectId(manifest.projectId);
  const targetProjectId = selected ?? manifest.projectId;
  assertProjectId(targetProjectId);
  verifyDeclared(manifest, byName);
  const state = readRegistry(byName.get(SITE_REGISTRY_PATH));
  if (!state && [...byName.keys()].some((p) => p.startsWith('content/__mosetta_media__/'))) {
    throw new BackupIntegrityError('Managed media objects require editor metadata');
  }
  if (!state && byName.has(SITE_MEMORY_PATH)) throw new BackupIntegrityError('Project memory requires editor metadata');
  state?.validate(byName, manifest.projectId, mediaBytesMatchType);
  return { byName, manifest, targetProjectId, state };
}
