import { IdentityError } from '@mosetta/identity';

export interface IMediaDigestStream extends WritableStream<Uint8Array> {
  readonly digest: Promise<ArrayBuffer>;
}

export type TMediaHashing = (algorithm: 'SHA-256') => IMediaDigestStream;

/** Native runtime streaming digest (e.g. workerd `crypto.DigestStream`). */
export const nativeMediaHashing: TMediaHashing = (algorithm) => {
  const Constructor = (crypto as Crypto & {
    DigestStream?: new (algorithm: string) => IMediaDigestStream;
  }).DigestStream;
  if (!Constructor) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  return new Constructor(algorithm);
};

/** Portable Web Crypto fallback for runtimes without `crypto.DigestStream`. */
export const subtleMediaHashing: TMediaHashing = (algorithm) => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let resolveDigest!: (value: ArrayBuffer) => void;
  let rejectDigest!: (reason: unknown) => void;
  const digest = new Promise<ArrayBuffer>((resolve, reject) => {
    resolveDigest = resolve;
    rejectDigest = reject;
  });
  const stream = new WritableStream<Uint8Array>({
    write(chunk) {
      chunks.push(chunk);
      total += chunk.byteLength;
    },
    async close() {
      try {
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolveDigest(await crypto.subtle.digest(algorithm, merged));
      } catch (error) {
        rejectDigest(error);
      }
    },
    abort(reason) {
      rejectDigest(reason);
    },
  });
  return Object.assign(stream, { digest });
};

export const mediaHex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((one) => one.toString(16).padStart(2, '0')).join('');

export function mediaVersion(value: string | null): string {
  const plain = value?.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  if (!plain || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(plain)) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  return plain;
}

export const mediaRange = (header: string | undefined, size: number): {
  offset: number;
  length: number;
} | null => {
  if (header === undefined) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || !m[1] && !m[2]) throw new IdentityError('INVALID_REQUEST');
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  let end = m[1] && m[2] ? Number(m[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
    throw new IdentityError('INVALID_REQUEST');
  }
  end = Math.min(end, size - 1);
  return { offset: start, length: end - start + 1 };
};

/** Streams a bounded media body through SHA-256 verification without buffering unless the hasher requires it. */
export async function streamedMediaSha256(
  body: ReadableStream<Uint8Array>,
  size: number,
  hashing: TMediaHashing = nativeMediaHashing,
): Promise<string> {
  const hash = hashing('SHA-256');
  let count = 0;
  const bounded = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      count += chunk.byteLength;
      if (count > size) throw new IdentityError('FORBIDDEN');
      controller.enqueue(chunk);
    },
  });
  const [, value] = await Promise.all([body.pipeThrough(bounded).pipeTo(hash), hash.digest]);
  if (count !== size) throw new IdentityError('FORBIDDEN');
  return mediaHex(value);
}
