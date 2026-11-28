import { isMediaTarget, mediaIssue } from '@mosetta/content/media';
import type { IMediaResourceTarget, IMediaUploadInput } from '@mosetta/content/media';
import { MediaIntegrityError, MediaRequestError } from './errors';
import { MEDIA_PREVIEW_MAX_LIFETIME_MS } from './mediaPaths';
import type { IMediaStoredBytes } from './storageModel';

export interface IMediaExpectedBytes {
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
}

export interface IMediaCompleteInput {
  readonly ticket: string;
}

export interface IMediaShareInput {
  readonly previewToken: string;
  readonly expiresAtMs: number;
}

const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const TARGET_KEYS: ReadonlySet<string> = new Set(['resourceId', 'incarnation']);
const UPLOAD_KEYS: ReadonlySet<string> = new Set(['scopeId', 'name', 'type', 'size', 'sha256']);
const SHARE_KEYS: ReadonlySet<string> = new Set(['previewToken', 'expiresAtMs']);

/** Centralized input, identifier, lifetime, and byte-metadata validators for `@mosetta/media`. */
export class MediaValidator {
  static isProjectId(value: string): boolean {
    return PROJECT_ID_RE.test(value);
  }

  static isSha256Hex(value: unknown): value is string {
    return typeof value === 'string' && SHA256_HEX_RE.test(value);
  }

  static hasOnlyKeys(value: object, allowed: ReadonlySet<string>): boolean {
    return Object.keys(value).every((key) => allowed.has(key));
  }

  static isValidPreviewLifetime(expiresAtMs: number, nowMs: number): boolean {
    return Number.isSafeInteger(expiresAtMs)
      && expiresAtMs > nowMs
      && expiresAtMs <= nowMs + MEDIA_PREVIEW_MAX_LIFETIME_MS;
  }

  static assertUploadInput(input: IMediaUploadInput): void {
    const valid = Boolean(input)
      && MediaValidator.hasOnlyKeys(input, UPLOAD_KEYS)
      && typeof input.scopeId === 'string'
      && SCOPE_ID_RE.test(input.scopeId)
      && typeof input.name === 'string'
      && input.name.length > 0
      && input.name.length <= 200
      && typeof input.type === 'string'
      && typeof input.size === 'number'
      && !mediaIssue(input.type, input.size)
      && MediaValidator.isSha256Hex(input.sha256);
    if (!valid) {
      throw new MediaRequestError('Media upload input failed validation');
    }
  }

  static assertTicketInput(input: IMediaCompleteInput): void {
    if (!input || Object.keys(input).length !== 1 || !MediaValidator.isSha256Hex(input.ticket)) {
      throw new MediaRequestError('Media completion ticket input is invalid');
    }
  }

  static assertTargetInput(input: IMediaResourceTarget): void {
    if (!input || !MediaValidator.hasOnlyKeys(input, TARGET_KEYS) || !isMediaTarget(input)) {
      throw new MediaRequestError('Media resource target is invalid');
    }
  }

  static assertShareInput(input: IMediaShareInput, nowMs: number): void {
    const valid = Boolean(input)
      && MediaValidator.hasOnlyKeys(input, SHARE_KEYS)
      && typeof input.previewToken === 'string'
      && MediaValidator.isValidPreviewLifetime(input.expiresAtMs, nowMs);
    if (!valid) {
      throw new MediaRequestError('Media preview share input is invalid');
    }
  }

  static assertStoredBytesMatch(
    object: IMediaStoredBytes | null,
    expected: IMediaExpectedBytes,
  ): asserts object is IMediaStoredBytes {
    if (
      !object
      || !object.version
      || object.sha256 !== expected.sha256
      || object.size !== expected.size
      || object.type !== expected.type
    ) {
      throw new MediaIntegrityError('Stored media object metadata did not match expected asset');
    }
  }
}
