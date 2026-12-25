// Immutable SHA-256 content-addressed cache under `~/.mosetta/cache/` for pre-built palettes, site snapshots, and media.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Errors } from '@mosetta/core';
import type {
  ICachedFileEntry,
  ICachedMediaBlob,
  ICachedPaletteRelease,
  ICachedSiteMediaRecord,
  ICachedSitePageRecord,
  ICachedSiteTwinSnapshot,
  IPutCachedMediaOptions,
} from './twinCacheTypes';
import { DevTwinError } from './twinErrors';

export type {
  ICachedFileEntry,
  ICachedMediaBlob,
  ICachedPaletteRelease,
  ICachedSiteMediaRecord,
  ICachedSitePageRecord,
  ICachedSiteTwinSnapshot,
  IPutCachedMediaOptions,
};

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SRI_SHA256_RE = /^sha256-([A-Za-z0-9+/]{43}=)$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function defaultTwinCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MOSETTA_CACHE_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.mosetta', 'cache');
}

export function sha256DigestOf(bytes: Uint8Array): { readonly sha256: string; readonly sri: string } {
  const raw = crypto.createHash('sha256').update(bytes).digest();
  return { sha256: raw.toString('hex'), sri: `sha256-${raw.toString('base64')}` };
}

export function sriToSha256Hex(sri: string): string | null {
  const match = SRI_SHA256_RE.exec(sri);
  if (!match) return null;
  return Buffer.from(match[1], 'base64').toString('hex');
}

function slugSegment(raw: string): string {
  return raw.replaceAll('/', '__').replace(/[^A-Za-z0-9._-]/g, '_');
}

function shortHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function writeAtomic(filePath: string, data: Uint8Array | string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.renameSync(tmp, filePath);
  } catch (caught) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // safe: temporary file cleanup is best-effort after a failed write
    }
    throw new DevTwinError('TWIN_SYNC_FAILED', `Failed writing cache file ${filePath}`, Errors.toError(caught));
  }
}

function readJsonOrNull<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === 'ENOENT') return null;
    // fallback: corrupted cache metadata is treated as a cache miss
    return null;
  }
}

/** Content-addressed SHA-256 disk cache for remote pre-built palettes, site snapshots, and media. */
export class DevTwinCacheStore {
  readonly rootDir: string;

  constructor(cacheDir: string = defaultTwinCacheDir()) {
    this.rootDir = path.resolve(cacheDir);
  }

  blobPath(sha256: string): string {
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new DevTwinError('TWIN_UNSAFE_PATH', `Invalid SHA-256 digest "${sha256}"`);
    }
    return path.join(this.rootDir, 'blobs', sha256.slice(0, 2), sha256);
  }

  putBlob(bytes: Uint8Array, expectedSri?: string): { readonly sha256: string; readonly sri: string; readonly size: number } {
    const { sha256, sri } = sha256DigestOf(bytes);
    if (expectedSri && expectedSri !== sri) {
      throw new DevTwinError('CACHE_INTEGRITY_MISMATCH', `SHA-256 integrity mismatch: expected ${expectedSri}, got ${sri}`);
    }
    const target = this.blobPath(sha256);
    if (!fs.existsSync(target)) writeAtomic(target, bytes, 0o644);
    return { sha256, sri, size: bytes.byteLength };
  }

  hasBlob(sha256: string): boolean {
    return SHA256_HEX_RE.test(sha256) && fs.existsSync(this.blobPath(sha256));
  }

  readBlob(sha256: string, verify = true): Uint8Array | null {
    const target = this.blobPath(sha256);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(fs.readFileSync(target));
    } catch (caught) {
      if ((caught as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new DevTwinError('TWIN_SYNC_FAILED', `Failed reading cached blob ${sha256}`, Errors.toError(caught));
    }
    if (verify) {
      const actual = sha256DigestOf(bytes).sha256;
      if (actual !== sha256) {
        throw new DevTwinError('CACHE_INTEGRITY_MISMATCH', `Cached blob ${sha256} failed SHA-256 verification (got ${actual})`);
      }
    }
    return bytes;
  }

  releasePath(palette: string, version: string, integrity: string): string {
    const pkgSlug = slugSegment(palette);
    const verSlug = slugSegment(version);
    const intSlug = shortHash(integrity);
    if (!SAFE_SEGMENT_RE.test(pkgSlug) || !SAFE_SEGMENT_RE.test(verSlug)) {
      throw new DevTwinError('TWIN_UNSAFE_PATH', `Invalid palette cache path for ${palette}@${version}`);
    }
    return path.join(this.rootDir, 'palettes', pkgSlug, verSlug, `${intSlug}.json`);
  }

  private latestPointerPath(palette: string, sourceUrl: string): string {
    return path.join(this.rootDir, 'palettes', 'latest', `${slugSegment(palette)}--${shortHash(sourceUrl)}.json`);
  }

  hasCompleteRelease(palette: string, version: string, integrity: string): boolean {
    const release = this.getRelease(palette, version, integrity);
    return Boolean(release && Object.values(release.files).every((entry) => this.hasBlob(entry.sha256)));
  }

  getRelease(palette: string, version: string, integrity: string): ICachedPaletteRelease | null {
    const parsed = readJsonOrNull<ICachedPaletteRelease>(this.releasePath(palette, version, integrity));
    if (!parsed || parsed.format !== 1 || parsed.palette !== palette || parsed.version !== version) return null;
    return parsed.integrity === integrity ? parsed : null;
  }

  putRelease(release: ICachedPaletteRelease): void {
    writeAtomic(this.releasePath(release.palette, release.version, release.integrity), `${JSON.stringify(release, null, 2)}\n`, 0o644);
    writeAtomic(
      this.latestPointerPath(release.palette, release.sourceUrl),
      `${JSON.stringify({ palette: release.palette, version: release.version, integrity: release.integrity })}\n`,
      0o644,
    );
  }

  getLatestRelease(palette: string, sourceUrl: string): ICachedPaletteRelease | null {
    const ptr = readJsonOrNull<{ readonly palette?: string; readonly version?: string; readonly integrity?: string }>(
      this.latestPointerPath(palette, sourceUrl),
    );
    if (!ptr?.palette || !ptr.version || !ptr.integrity) return null;
    const release = this.getRelease(ptr.palette, ptr.version, ptr.integrity);
    if (!release) return null;
    return Object.values(release.files).every((entry) => this.hasBlob(entry.sha256)) ? release : null;
  }

  private siteSnapshotPath(siteOrigin: string): string {
    return path.join(this.rootDir, 'sites', shortHash(siteOrigin.replace(/\/+$/, '')), 'snapshot.json');
  }

  putSiteSnapshot(snapshot: ICachedSiteTwinSnapshot): void {
    writeAtomic(this.siteSnapshotPath(snapshot.siteOrigin), `${JSON.stringify(snapshot, null, 2)}\n`, 0o600);
  }

  getSiteSnapshot(siteOrigin: string): ICachedSiteTwinSnapshot | null {
    const parsed = readJsonOrNull<ICachedSiteTwinSnapshot>(this.siteSnapshotPath(siteOrigin));
    return parsed?.format === 1 ? parsed : null;
  }

  private mediaMetaPath(siteOrigin: string, resourceId: string, incarnation: string): string {
    const key = `${slugSegment(resourceId)}--${slugSegment(incarnation)}.json`;
    return path.join(this.rootDir, 'media', shortHash(siteOrigin.replace(/\/+$/, '')), 'index', key);
  }

  putMedia(
    siteOrigin: string,
    ref: { readonly resourceId: string; readonly incarnation: string },
    options: IPutCachedMediaOptions,
  ): ICachedMediaBlob {
    const expectedSri = options.expectedSha256
      ? `sha256-${Buffer.from(options.expectedSha256, 'hex').toString('base64')}`
      : undefined;
    const stored = this.putBlob(options.bytes, expectedSri);
    writeAtomic(
      this.mediaMetaPath(siteOrigin, ref.resourceId, ref.incarnation),
      `${JSON.stringify({
        sha256: stored.sha256,
        contentType: options.contentType,
        size: stored.size,
        isPublic: options.isPublic,
        scopeId: options.scopeId,
      })}\n`,
      0o600,
    );
    return {
      sha256: stored.sha256,
      contentType: options.contentType,
      size: stored.size,
      isPublic: options.isPublic,
      scopeId: options.scopeId,
      bytes: options.bytes,
    };
  }

  getMedia(siteOrigin: string, ref: { readonly resourceId: string; readonly incarnation: string }): ICachedMediaBlob | null {
    const meta = readJsonOrNull<{
      readonly sha256?: string;
      readonly contentType?: string;
      readonly size?: number;
      readonly isPublic?: boolean;
      readonly scopeId?: string;
    }>(this.mediaMetaPath(siteOrigin, ref.resourceId, ref.incarnation));
    if (!meta?.sha256 || !meta.contentType) return null;
    const bytes = this.readBlob(meta.sha256, true);
    if (!bytes) return null;
    return {
      sha256: meta.sha256,
      contentType: meta.contentType,
      size: bytes.byteLength,
      isPublic: meta.isPublic === true,
      scopeId: typeof meta.scopeId === 'string' && meta.scopeId ? meta.scopeId : 'common',
      bytes,
    };
  }
}
