import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MediaDigestCalculator,
  MediaIntegrityError,
  MediaRequestError,
  MediaUnavailableError,
} from '../src/media';

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MediaDigestCalculator & streamDigests', () => {
  it('encodes hex buffers and generates random hex nonces of requested length', () => {
    const raw = new Uint8Array([0, 10, 255, 16]).buffer;
    expect(MediaDigestCalculator.toHex(raw)).toBe('000aff10');
    expect(MediaDigestCalculator.toHex(new Uint8Array(raw))).toBe('000aff10');

    const random = MediaDigestCalculator.randomHex(32);
    expect(random).toMatch(/^[a-f0-9]{64}$/);
    expect(MediaDigestCalculator.randomHex(16)).toMatch(/^[a-f0-9]{32}$/);
  });

  it('computes SHA-256 over multi-chunk streams with MediaDigestCalculator.subtleHashing', async () => {
    const partA = new TextEncoder().encode('hello ');
    const partB = new TextEncoder().encode('mosetta media');
    const combined = new Uint8Array([...partA, ...partB]);
    const expected = createHash('sha256').update(combined).digest('hex');

    const actual = await MediaDigestCalculator.streamedSha256(
      streamFromChunks([partA, partB]),
      combined.byteLength,
      MediaDigestCalculator.subtleHashing,
    );
    expect(actual).toBe(expected);

    const viaSingleChunk = await MediaDigestCalculator.streamedSha256(
      streamFromChunks([combined]),
      combined.byteLength,
      MediaDigestCalculator.subtleHashing,
    );
    expect(viaSingleChunk).toBe(expected);
  });

  it('rejects oversized and undersized streams with MediaIntegrityError', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    await expect(
      MediaDigestCalculator.streamedSha256(streamFromChunks([payload]), 4, MediaDigestCalculator.subtleHashing),
    ).rejects.toBeInstanceOf(MediaIntegrityError);

    await expect(
      MediaDigestCalculator.streamedSha256(streamFromChunks([payload]), 6, MediaDigestCalculator.subtleHashing),
    ).rejects.toBeInstanceOf(MediaIntegrityError);
  });

  it('throws MediaUnavailableError when crypto.DigestStream is absent and uses it when present', async () => {
    const originalCrypto = crypto;
    vi.stubGlobal('crypto', new Proxy(originalCrypto, {
      get(target, prop) {
        if (prop === 'DigestStream') return undefined;
        const val = Reflect.get(target, prop);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    }));
    expect(() => MediaDigestCalculator.nativeHashing('SHA-256')).toThrow(MediaUnavailableError);

    vi.stubGlobal('crypto', new Proxy(originalCrypto, {
      get(target, prop) {
        if (prop === 'DigestStream') {
          return class FakeDigestStream extends WritableStream<Uint8Array> {
            readonly digest: Promise<ArrayBuffer>;

            constructor(algorithm: string) {
              const fallback = MediaDigestCalculator.subtleHashing(algorithm as 'SHA-256');
              const writer = fallback.getWriter();
              super({
                write: (chunk) => writer.write(chunk),
                close: () => writer.close(),
                abort: (reason) => writer.abort(reason),
              });
              this.digest = fallback.digest;
            }
          };
        }
        const val = Reflect.get(target, prop);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    }));
    const bytes = new TextEncoder().encode('native-digest');
    const digest = await MediaDigestCalculator.streamedSha256(streamFromChunks([bytes]), bytes.byteLength);
    expect(digest).toBe(createHash('sha256').update(bytes).digest('hex'));
  });

  it('parses quoted and unquoted ETag versions and rejects invalid tokens', () => {
    expect(MediaDigestCalculator.parseVersion('"abc-123:v1"')).toBe('abc-123:v1');
    expect(MediaDigestCalculator.parseVersion('etag_value.1')).toBe('etag_value.1');
    expect(() => MediaDigestCalculator.parseVersion(null)).toThrow(MediaUnavailableError);
    expect(() => MediaDigestCalculator.parseVersion('""')).toThrow(MediaUnavailableError);
    expect(() => MediaDigestCalculator.parseVersion('bad token with spaces')).toThrow(MediaUnavailableError);
  });

  it('parses valid HTTP byte ranges and rejects malformed or out-of-bounds ranges', () => {
    expect(MediaDigestCalculator.parseRange(undefined, 100)).toBeNull();
    expect(MediaDigestCalculator.parseRange('bytes=0-9', 100)).toEqual({ offset: 0, length: 10 });
    expect(MediaDigestCalculator.parseRange('bytes=50-', 100)).toEqual({ offset: 50, length: 50 });
    expect(MediaDigestCalculator.parseRange('bytes=-20', 100)).toEqual({ offset: 80, length: 20 });
    expect(MediaDigestCalculator.parseRange('bytes=90-500', 100)).toEqual({ offset: 90, length: 10 });
    expect(MediaDigestCalculator.parseRange('bytes=-500', 100)).toEqual({ offset: 0, length: 100 });

    for (const invalid of ['bytes=-', 'items=0-5', 'bytes=50-40', 'bytes=100-105', 'bytes=0-1,2-3']) {
      expect(() => MediaDigestCalculator.parseRange(invalid, 100)).toThrow(MediaRequestError);
    }
  });
});
