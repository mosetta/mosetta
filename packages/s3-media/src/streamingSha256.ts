import { IdentityError } from '@mosetta/identity';

// Pure-ESM incremental FIPS 180-4 SHA-256 over Web APIs only.
// Works identically in Deno / edge-runtime, Node 22+, workerd, and browsers
// without requiring `crypto.DigestStream` or `node:crypto`.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export const EMPTY_SHA256_HEX = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const encoder = new TextEncoder();

export interface IIncrementalSha256 {
  update(chunk: Uint8Array): void;
  digest(): Uint8Array;
  digestHex(): string;
}

export interface IStreamedSha256Result {
  readonly bytes: number;
  readonly sha256: string;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function compressBlock(state: Uint32Array, w: Uint32Array, data: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i++) {
    const p = offset + i * 4;
    w[i] = ((data[p] << 24) | (data[p + 1] << 16) | (data[p + 2] << 8) | data[p + 3]) >>> 0;
  }
  for (let i = 16; i < 64; i++) {
    const w15 = w[i - 15];
    const w2 = w[i - 2];
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }

  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];

  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (S0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

/** Creates an incremental FIPS 180-4 SHA-256 hasher. `digest()` is non-destructive. */
export function createIncrementalSha256(): IIncrementalSha256 {
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const work = new Uint32Array(64);
  const block = new Uint8Array(64);
  let blockLen = 0;
  let totalBytes = 0;

  return {
    update(chunk: Uint8Array): void {
      const len = chunk.byteLength;
      if (len === 0) return;
      totalBytes += len;
      let offset = 0;

      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, len);
        block.set(chunk.subarray(0, take), blockLen);
        blockLen += take;
        offset += take;
        if (blockLen === 64) {
          compressBlock(state, work, block, 0);
          blockLen = 0;
        }
      }

      while (offset + 64 <= len) {
        compressBlock(state, work, chunk, offset);
        offset += 64;
      }

      if (offset < len) {
        block.set(chunk.subarray(offset), 0);
        blockLen = len - offset;
      }
    },

    digest(): Uint8Array {
      const finalState = new Uint32Array(state);
      const finalWork = new Uint32Array(64);
      const padLen = blockLen < 56 ? 64 : 128;
      const pad = new Uint8Array(padLen);
      pad.set(block.subarray(0, blockLen), 0);
      pad[blockLen] = 0x80;

      const bitHi = Math.floor(totalBytes / 0x20000000);
      const bitLo = (totalBytes << 3) >>> 0;
      const padView = new DataView(pad.buffer);
      padView.setUint32(padLen - 8, bitHi, false);
      padView.setUint32(padLen - 4, bitLo, false);

      compressBlock(finalState, finalWork, pad, 0);
      if (padLen === 128) {
        compressBlock(finalState, finalWork, pad, 64);
      }

      const out = new Uint8Array(32);
      const outView = new DataView(out.buffer);
      for (let i = 0; i < 8; i++) {
        outView.setUint32(i * 4, finalState[i], false);
      }
      return out;
    },

    digestHex(): string {
      return bytesToHex(this.digest());
    },
  };
}

/** Synchronous SHA-256 hex digest of a UTF-8 string or byte array. */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const hasher = createIncrementalSha256();
  hasher.update(bytes);
  return hasher.digestHex();
}

/**
 * Streams a `ReadableStream<Uint8Array>` chunk-by-chunk through incremental SHA-256,
 * aborting immediately if total bytes exceed `maxBytes`.
 */
export async function streamedSha256(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<IStreamedSha256Result> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    await stream.cancel();
    throw new IdentityError('FORBIDDEN');
  }
  const hasher = createIncrementalSha256();
  const reader = stream.getReader();
  let bytes = 0;
  let done = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        break;
      }
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        done = true;
        throw new IdentityError('FORBIDDEN');
      }
      hasher.update(next.value);
    }
    return { bytes, sha256: hasher.digestHex() };
  } finally {
    if (!done) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}
