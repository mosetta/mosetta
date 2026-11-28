import { PRIVATE_MEDIA_PREFIX } from '@mosetta/content/media';
import { safeStoreKey } from '@mosetta/stores';
import type { IManagedMediaProfile, IProjectMediaStorageBinding } from '@mosetta/tenancy';
import {
  S3MediaConfigError,
  S3MediaIntegrityError,
  S3MediaRequestError,
  S3MediaUpstreamError,
} from './errors';
import { S3SigV4Signer } from './s3SigV4Signer';
import { Sha256StreamHasher } from './streamingSha256';

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PROFILE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;

export interface IMediaByteRange {
  readonly offset: number;
  readonly length: number;
}

function isValidBucket(value: unknown): value is string {
  return typeof value === 'string' && BUCKET_RE.test(value);
}

/**
 * Pure codec and validator for S3 media keys, URLs, bindings, profiles, ETags,
 * byte ranges, and checksum headers.
 */
export class S3MediaKeyCodec {
  /** Extracts and validates a strong unquoted ETag version token. */
  static parseVersion(value: string | null): string {
    const plain = value?.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
    if (!plain || !VERSION_RE.test(plain)) {
      throw new S3MediaUpstreamError('S3 response is missing a valid ETag version token', {
        code: 'IDENTITY_UNAVAILABLE',
        retryable: false,
      });
    }
    return plain;
  }

  /** Parses and validates a single HTTP `Range: bytes=...` header against the exact asset size. */
  static parseRange(header: string | undefined, size: number): IMediaByteRange | null {
    if (header === undefined) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!match || (!match[1] && !match[2])) {
      throw new S3MediaRequestError('Malformed HTTP Range header', {
        details: { header },
      });
    }
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const rawEnd = match[1] && match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || start < 0 || rawEnd < start || start >= size) {
      throw new S3MediaRequestError('Requested HTTP byte range is out of bounds', {
        details: { header, size },
      });
    }
    const end = Math.min(rawEnd, size - 1);
    return { offset: start, length: end - start + 1 };
  }

  /** Decodes an S3 base64 `x-amz-checksum-sha256` header into a 64-char lowercase hex string. */
  static parseSha256Header(value: string | null): string | null {
    if (!value) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      const binary = atob(trimmed);
      if (binary.length !== 32) return null;
      const bytes = new Uint8Array(32);
      for (let i = 0; i < 32; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return Sha256StreamHasher.bytesToHex(bytes);
    } catch {
      // fallback: malformed base64 header cannot be trusted; callers fall back to streaming SHA-256
      return null;
    }
  }

  static parseContentLength(value: string | null): number | null {
    if (value === null) return null;
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }

  static isValidPrefix(value: string | undefined): value is string {
    return typeof value === 'string'
      && value.length > 0
      && !value.startsWith('/')
      && value.endsWith('/')
      && value === safeStoreKey(value, { allowTrailingSlash: true });
  }

  static bindingFingerprintSync(
    binding: Omit<IProjectMediaStorageBinding, 'bindingId' | 'physicalFingerprint'>,
  ): string {
    return Sha256StreamHasher.hashHex(JSON.stringify([
      binding.projectId,
      binding.profileId,
      binding.endpoint,
      binding.privateBucket,
      binding.privatePrefix,
      binding.publicBucket,
      binding.publicPrefix,
      binding.publicBase,
    ]));
  }

  static validateProfile(profile: IManagedMediaProfile, allowHttp: boolean): IManagedMediaProfile {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      throw new S3MediaConfigError('Managed media profile must be an object');
    }
    const validId = typeof profile.id === 'string' && PROFILE_ID_RE.test(profile.id);
    const validBuckets = isValidBucket(profile.privateBucket)
      && isValidBucket(profile.publicBucket)
      && profile.privateBucket !== profile.publicBucket;
    if (!validId || !validBuckets) {
      throw new S3MediaConfigError('Managed media profile has invalid id or bucket isolation');
    }
    return {
      id: profile.id,
      endpoint: S3SigV4Signer.normalizeEndpointUrl(profile.endpoint, allowHttp),
      privateBucket: profile.privateBucket,
      publicBucket: profile.publicBucket,
      publicBase: S3SigV4Signer.normalizeEndpointUrl(profile.publicBase, allowHttp),
    };
  }

  static validateBinding(projectId: string, binding: IProjectMediaStorageBinding): void {
    const validBuckets = Boolean(binding)
      && isValidBucket(binding.privateBucket)
      && isValidBucket(binding.publicBucket)
      && binding.privateBucket !== binding.publicBucket;
    const validPrefixes = Boolean(binding)
      && S3MediaKeyCodec.isValidPrefix(binding.privatePrefix)
      && S3MediaKeyCodec.isValidPrefix(binding.publicPrefix);
    if (!validBuckets || !validPrefixes) {
      throw new S3MediaConfigError('Media storage binding has invalid buckets or prefixes');
    }
    if (
      binding.projectId !== projectId
      || S3MediaKeyCodec.bindingFingerprintSync(binding) !== binding.physicalFingerprint
    ) {
      throw new S3MediaIntegrityError('Media storage binding project or physical fingerprint mismatch', {
        code: 'IDENTITY_UNAVAILABLE',
      });
    }
  }

  static privateKey(binding: IProjectMediaStorageBinding, key: string): string {
    return binding.privatePrefix + PRIVATE_MEDIA_PREFIX + safeStoreKey(key);
  }

  static publicKey(binding: IProjectMediaStorageBinding, key: string): string {
    return binding.publicPrefix + safeStoreKey(key);
  }

  static publicUrl(binding: IProjectMediaStorageBinding, finalKey: string): string {
    const encoded = safeStoreKey(finalKey).split('/').map(encodeURIComponent).join('/');
    return `${binding.publicBase.replace(/\/$/, '')}/${encoded}`;
  }
}

/** @deprecated Use `S3MediaKeyCodec.parseVersion(...)` instead. */
export function mediaVersion(value: string | null): string {
  return S3MediaKeyCodec.parseVersion(value);
}

/** @deprecated Use `S3MediaKeyCodec.parseRange(...)` instead. */
export function mediaRange(header: string | undefined, size: number): IMediaByteRange | null {
  return S3MediaKeyCodec.parseRange(header, size);
}

/** @deprecated Use `S3MediaKeyCodec.parseSha256Header(...)` instead. */
export function parseS3Sha256Header(value: string | null): string | null {
  return S3MediaKeyCodec.parseSha256Header(value);
}
