import { Errors } from '@mosetta/core';
import { MediaIntegrityError, MediaRequestError, MediaUnavailableError } from './errors';

export interface IMediaDigestStream extends WritableStream<Uint8Array> {
  readonly digest: Promise<ArrayBuffer>;
}

export type TMediaHashing = (algorithm: 'SHA-256') => IMediaDigestStream;

export interface IMediaByteRange {
  readonly offset: number;
  readonly length: number;
}

const VERSION_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
const BYTE_RANGE_RE = /^bytes=(\d*)-(\d*)$/;

/** Streaming SHA-256 hashing, hex encoding, ETag version parsing, and HTTP byte-range parsing. */
export class MediaDigestCalculator {
  /** Native runtime streaming digest (e.g. workerd `crypto.DigestStream`). */
  static nativeHashing(algorithm: 'SHA-256'): IMediaDigestStream {
    const Constructor = (crypto as Crypto & {
      DigestStream?: new (algorithm: string) => IMediaDigestStream;
    }).DigestStream;
    if (!Constructor) {
      throw new MediaUnavailableError('Runtime does not expose crypto.DigestStream');
    }
    return new Constructor(algorithm);
  }

  /** Portable Web Crypto fallback for runtimes without `crypto.DigestStream`. */
  static subtleHashing(algorithm: 'SHA-256'): IMediaDigestStream {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let resolveDigest!: (value: ArrayBuffer) => void;
    let rejectDigest!: (reason: unknown) => void;
    const digest = new Promise<ArrayBuffer>((resolve, reject) => {
      resolveDigest = resolve;
      rejectDigest = reject;
    });
    const stream = new WritableStream<Uint8Array>({
      write(chunk): void {
        chunks.push(chunk);
        total += chunk.byteLength;
      },
      async close(): Promise<void> {
        try {
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          resolveDigest(await crypto.subtle.digest(algorithm, merged));
        } catch (error) {
          rejectDigest(Errors.toError(error));
        }
      },
      abort(reason): void {
        rejectDigest(Errors.toError(reason));
      },
    });
    return Object.assign(stream, { digest });
  }

  static toHex(bytes: ArrayBuffer | Uint8Array): string {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return [...view].map((one) => one.toString(16).padStart(2, '0')).join('');
  }

  static randomHex(byteLength = 32): string {
    return MediaDigestCalculator.toHex(crypto.getRandomValues(new Uint8Array(byteLength)));
  }

  static parseVersion(value: string | null): string {
    const plain = value?.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
    if (!plain || !VERSION_TOKEN_RE.test(plain)) {
      throw new MediaUnavailableError('Media storage returned an invalid object version token');
    }
    return plain;
  }

  static parseRange(header: string | undefined, size: number): IMediaByteRange | null {
    if (header === undefined) return null;
    const match = BYTE_RANGE_RE.exec(header);
    if (!match || (!match[1] && !match[2])) {
      throw new MediaRequestError('Invalid HTTP Range header syntax');
    }
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const rawEnd = match[1] && match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || start < 0 || rawEnd < start || start >= size) {
      throw new MediaRequestError('Requested HTTP Range is outside object bounds');
    }
    const end = Math.min(rawEnd, size - 1);
    return { offset: start, length: end - start + 1 };
  }

  /** Streams a bounded media body through SHA-256 verification without buffering unless the hasher requires it. */
  static async streamedSha256(
    body: ReadableStream<Uint8Array>,
    size: number,
    hashing: TMediaHashing = MediaDigestCalculator.nativeHashing,
  ): Promise<string> {
    const hash = hashing('SHA-256');
    let count = 0;
    const bounded = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller): void {
        count += chunk.byteLength;
        if (count > size) {
          throw new MediaIntegrityError('Streamed media body exceeded expected byte length');
        }
        controller.enqueue(chunk);
      },
    });
    const [, value] = await Promise.all([body.pipeThrough(bounded).pipeTo(hash), hash.digest]);
    if (count !== size) {
      throw new MediaIntegrityError('Streamed media body byte length did not match expected size');
    }
    return MediaDigestCalculator.toHex(value);
  }
}

/** @deprecated Use `MediaDigestCalculator.nativeHashing` instead. */
export const nativeMediaHashing: TMediaHashing = (algorithm) => MediaDigestCalculator.nativeHashing(algorithm);

/** @deprecated Use `MediaDigestCalculator.subtleHashing` instead. */
export const subtleMediaHashing: TMediaHashing = (algorithm) => MediaDigestCalculator.subtleHashing(algorithm);

/** @deprecated Use `MediaDigestCalculator.toHex(...)` instead. */
export const mediaHex = (bytes: ArrayBuffer): string => MediaDigestCalculator.toHex(bytes);

/** @deprecated Use `MediaDigestCalculator.parseVersion(...)` instead. */
export function mediaVersion(value: string | null): string {
  return MediaDigestCalculator.parseVersion(value);
}

/** @deprecated Use `MediaDigestCalculator.parseRange(...)` instead. */
export const mediaRange = (header: string | undefined, size: number): IMediaByteRange | null => MediaDigestCalculator.parseRange(header, size);

/** @deprecated Use `MediaDigestCalculator.streamedSha256(...)` instead. */
export function streamedMediaSha256(
  body: ReadableStream<Uint8Array>,
  size: number,
  hashing: TMediaHashing = MediaDigestCalculator.nativeHashing,
): Promise<string> {
  return MediaDigestCalculator.streamedSha256(body, size, hashing);
}
