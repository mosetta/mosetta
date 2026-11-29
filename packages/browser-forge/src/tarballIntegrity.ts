import { gunzip, parseTar } from '@mosetta/tar';
import { ForgeLockError } from './errors';
import type { ILockPackageEntry } from './lockResolver';
import type { MutableMemoryFileSystem } from './mutableMemoryFileSystem';
import { bytesToBase64, path } from './nodeApiBrowser';

const CACHE_PREFIX = 'https://mosetta-forge.cache/pkg/';

export interface IReadyTarball {
  readonly entry: ILockPackageEntry;
  readonly bytes: Uint8Array;
}

export function toOwnedUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function stripLeadingSegment(name: string): string {
  const cleaned = name.replace(/^\.\//, '');
  const idx = cleaned.indexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

/**
 * Verifies a subresource integrity string (`sha512-...` or `sha256-...`) using Web Crypto.
 * No-ops when `expected` is null/empty (e.g. local untagged test tarballs), or throws `ForgeLockError` on mismatch.
 */
export async function verifyIntegrity(bytes: Uint8Array, expected: string | null | undefined, label: string): Promise<void> {
  if (!expected) return;
  const trimmed = expected.trim();
  const dash = trimmed.indexOf('-');
  if (dash <= 0) {
    throw new ForgeLockError(`package store: malformed integrity "${trimmed}" for ${label}`, {
      details: { label, integrity: trimmed },
    });
  }
  const algRaw = trimmed.slice(0, dash).toLowerCase();
  const digestExpected = trimmed.slice(dash + 1);
  const webAlg = algRaw === 'sha512' ? 'SHA-512' : algRaw === 'sha256' ? 'SHA-256' : null;
  if (!webAlg) {
    throw new ForgeLockError(`package store: unsupported integrity algorithm "${algRaw}" for ${label}`, {
      details: { label, algorithm: algRaw },
    });
  }
  const raw = new Uint8Array(await globalThis.crypto.subtle.digest(webAlg, toOwnedUint8Array(bytes)));
  const actual = bytesToBase64(raw);
  if (actual !== digestExpected) {
    throw new ForgeLockError(
      `package store: integrity mismatch for ${label} (expected ${algRaw}-${digestExpected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`,
      { details: { label, algorithm: algRaw } },
    );
  }
}

export function packageCacheKey(name: string, version: string): string {
  return `${CACHE_PREFIX}${encodeURIComponent(name)}@${encodeURIComponent(version)}.tgz`;
}

export async function unpackTarballToFs(fs: MutableMemoryFileSystem, rootDir: string, item: IReadyTarball): Promise<number> {
  const { entry, bytes } = item;
  const targetDir = path.join(rootDir, entry.dirRel);
  const mirrorTypes = entry.name.startsWith('@types/') || entry.name === 'csstype';
  const typesMirrorDir = mirrorTypes ? path.join(rootDir, 'node_modules', entry.name) : null;
  const tarBytes = await gunzip(bytes);
  let unpacked = 0;
  for (const file of parseTar(tarBytes)) {
    if (!file.name || file.name.endsWith('/')) continue;
    const rel = stripLeadingSegment(file.name);
    if (!rel || rel.startsWith('..') || rel.includes('/../')) continue;
    fs.set(path.join(targetDir, rel), file.data);
    if (typesMirrorDir && (rel.endsWith('.d.ts') || rel === 'package.json')) {
      fs.set(path.join(typesMirrorDir, rel), file.data);
    }
    unpacked++;
  }
  return unpacked;
}
