import { isReleaseArtifactBindingKey, releaseArtifactBindingKey, releaseManifestOfBinding } from '@mosetta/build/release-artifacts';
import { RELEASE_STORE_CONTRACT_BODY, RELEASE_STORE_CONTRACT_KEY, RELEASE_STORE_STALE_ETAG } from '@mosetta/build/release-store-contract';
import { DEPS_INDEX_KEY, isPaletteAllowedKey, parseReleaseManifestKey, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { IdentityError } from '@mosetta/identity';
import type { IPutMeta } from '@mosetta/stores';
import type { ICodeIoKeyOptions, TCodeIoOperation } from './codeIo';

interface IKeyCheckInput {
  readonly operation: TCodeIoOperation;
  readonly method: string;
  readonly key: string;
  readonly options?: ICodeIoKeyOptions;
}

function hasCasCondition(options?: ICodeIoKeyOptions): boolean {
  const hasMatch = typeof options?.ifMatch === 'string' && options.ifMatch.length > 0;
  const hasNoneMatch = options?.ifNoneMatch === '*';
  return hasMatch !== hasNoneMatch;
}

function allowedReleasePut(key: string, options?: ICodeIoKeyOptions): boolean {
  const palette = options?.palette;
  if (palette && !isPaletteAllowedKey(palette, key, 'release')) return false;
  const side = options?.side ?? 'public';
  if (key === STORE_INDEX_KEY) return hasCasCondition(options);
  if (key === DEPS_INDEX_KEY) return side === 'public' && hasCasCondition(options);
  if (key.startsWith('prefabs/')) return side === 'public';
  return releaseArtifactBindingKey(side, key) !== null && options?.ifNoneMatch === '*' && !options?.ifMatch;
}

function allowedBinding(input: IKeyCheckInput): boolean {
  const { operation, method, key, options } = input;
  if (operation !== 'release.push' || !options?.side) return false;
  const manifest = releaseManifestOfBinding(key);
  if (manifest && options.palette && parseReleaseManifestKey(manifest)?.pkg !== options.palette) return false;
  return method === 'GET' || (method === 'PUT' && options.ifNoneMatch === '*');
}

export function allowedReleaseKey(input: IKeyCheckInput): boolean {
  const { operation, method, key, options } = input;
  if (key === RELEASE_STORE_CONTRACT_KEY) return operation === 'release.push' && (method === 'GET' || method === 'PUT');
  if (isReleaseArtifactBindingKey(key)) return allowedBinding(input);
  if (key.startsWith('sources/') || key.startsWith('drafts/') || key.startsWith('releases/')) return false;
  if (method === 'GET') return true;
  return operation === 'release.push' && method === 'PUT' && allowedReleasePut(key, options);
}

export function validateContractWrite(body: string | Uint8Array, meta?: IPutMeta): void {
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  const create = meta?.ifNoneMatch === '*' && meta.ifMatch === undefined;
  const stale = meta?.ifMatch === RELEASE_STORE_STALE_ETAG && meta.ifNoneMatch === undefined;
  if (text !== RELEASE_STORE_CONTRACT_BODY || !(create || stale)
    || meta?.cacheControl !== 'no-cache' || meta.contentType !== 'application/json') throw new IdentityError('INVALID_REQUEST');
}
