/**
 * Browser-pure replacement for the narrow Node standard library surface used by `@mosetta/build`:
 * - POSIX `path` string math (no I/O)
 * - Synchronous pure-JS `sha1` and `sha256` hashes
 * - Static list of Node builtin module names
 */

export interface IBrowserHash {
  update(data: string | ArrayBufferView | ArrayBuffer): IBrowserHash;
  digest(): Uint8Array;
  digest(encoding: 'hex' | 'base64'): string;
  digest(encoding?: 'hex' | 'base64'): string | Uint8Array;
}

export interface IBrowserCrypto {
  getHashes(): readonly string[];
  createHash(algorithm: string): IBrowserHash;
}

export interface IBrowserPath {
  readonly sep: '/';
  readonly delimiter: ':';
  readonly posix: IBrowserPath;
  readonly win32: IBrowserPath;
  normalize(filePath: string): string;
  resolve(...segments: string[]): string;
  join(...segments: string[]): string;
  isAbsolute(filePath: string): boolean;
  dirname(filePath: string): string;
  basename(filePath: string, ext?: string): string;
  extname(filePath: string): string;
  relative(from: string, to: string): string;
  parse(filePath: string): {
    readonly root: string;
    readonly dir: string;
    readonly base: string;
    readonly ext: string;
    readonly name: string;
  };
}

const encoder = new TextEncoder();

function toBytes(input: string | ArrayBufferView | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return encoder.encode(input);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i++) result += bytes[i].toString(16).padStart(2, '0');
  return result;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, i + step);
    let part = '';
    for (let j = 0; j < slice.length; j++) part += String.fromCharCode(slice[j]);
    binary += part;
  }
  return btoa(binary);
}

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

function sha256Bytes(msg: Uint8Array): Uint8Array {
  const len = msg.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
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
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, h0, false);
  ov.setUint32(4, h1, false);
  ov.setUint32(8, h2, false);
  ov.setUint32(12, h3, false);
  ov.setUint32(16, h4, false);
  ov.setUint32(20, h5, false);
  ov.setUint32(24, h6, false);
  ov.setUint32(28, h7, false);
  return out;
}

function sha1Bytes(msg: Uint8Array): Uint8Array {
  const len = msg.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const w = new Uint32Array(80);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = ((n << 1) | (n >>> 31)) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, h0, false);
  ov.setUint32(4, h1, false);
  ov.setUint32(8, h2, false);
  ov.setUint32(12, h3, false);
  ov.setUint32(16, h4, false);
  return out;
}

class BrowserHash implements IBrowserHash {
  private readonly chunks: Uint8Array[] = [];

  constructor(private readonly algorithm: 'sha1' | 'sha256') {}

  update(data: string | ArrayBufferView | ArrayBuffer): IBrowserHash {
    this.chunks.push(toBytes(data));
    return this;
  }

  digest(): Uint8Array;
  digest(encoding: 'hex' | 'base64'): string;
  digest(encoding?: 'hex' | 'base64'): string | Uint8Array {
    const bytes = concatBytes(this.chunks);
    const hash = this.algorithm === 'sha256' ? sha256Bytes(bytes) : sha1Bytes(bytes);
    if (encoding === 'hex') return bytesToHex(hash);
    if (encoding === 'base64') return bytesToBase64(hash);
    return hash;
  }
}

export const crypto: IBrowserCrypto = {
  getHashes(): readonly string[] {
    return ['sha1', 'sha256'];
  },
  createHash(algorithm: string): IBrowserHash {
    const normalized = algorithm.toLowerCase();
    if (normalized !== 'sha1' && normalized !== 'sha256') {
      throw new Error(`browser-forge: unsupported hash algorithm "${algorithm}"`);
    }
    return new BrowserHash(normalized);
  },
};

function normalizeArray(parts: readonly string[], allowAboveRoot: boolean): string[] {
  const res: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (res.length && res[res.length - 1] !== '..') res.pop();
      else if (allowAboveRoot) res.push('..');
    } else {
      res.push(part);
    }
  }
  return res;
}

function normalize(filePath: string): string {
  if (!filePath) return '.';
  const isAbs = filePath.startsWith('/');
  const trailingSlash = filePath.endsWith('/');
  const parts = normalizeArray(filePath.split('/'), !isAbs);
  let out = parts.join('/');
  if (!out && !isAbs) out = '.';
  if (out && trailingSlash) out += '/';
  return (isAbs ? '/' : '') + out;
}

function resolve(...segments: string[]): string {
  let resolvedPath = '';
  let resolvedAbsolute = false;
  for (let i = segments.length - 1; i >= -1 && !resolvedAbsolute; i--) {
    const part = i >= 0 ? segments[i] : '/';
    if (!part) continue;
    resolvedPath = `${part}/${resolvedPath}`;
    resolvedAbsolute = part.startsWith('/');
  }
  const parts = normalizeArray(resolvedPath.split('/'), !resolvedAbsolute);
  return (resolvedAbsolute ? '/' : '') + parts.join('/') || (resolvedAbsolute ? '/' : '.');
}

function join(...segments: string[]): string {
  const joined = segments.filter(Boolean).join('/');
  return joined ? normalize(joined) : '.';
}

function isAbsolute(filePath: string): boolean {
  return filePath.startsWith('/');
}

function dirname(filePath: string): string {
  if (!filePath) return '.';
  let end = filePath.length;
  while (end > 1 && filePath.charCodeAt(end - 1) === 47) end--;
  const idx = filePath.lastIndexOf('/', end - 1);
  if (idx === -1) return '.';
  if (idx === 0) return '/';
  let i = idx;
  while (i > 1 && filePath.charCodeAt(i - 1) === 47) i--;
  return filePath.slice(0, i);
}

function basename(filePath: string, ext?: string): string {
  if (!filePath) return '';
  let end = filePath.length;
  while (end > 0 && filePath.charCodeAt(end - 1) === 47) end--;
  if (end === 0) return '';
  const start = filePath.lastIndexOf('/', end - 1) + 1;
  let base = filePath.slice(start, end);
  if (ext && base.endsWith(ext) && base.length > ext.length) base = base.slice(0, -ext.length);
  return base;
}

function extname(filePath: string): string {
  const base = basename(filePath);
  const idx = base.lastIndexOf('.');
  return idx <= 0 ? '' : base.slice(idx);
}

function relative(from: string, to: string): string {
  const f = resolve(from);
  const t = resolve(to);
  if (f === t) return '';
  const fromParts = f.split('/').filter(Boolean);
  const toParts = t.split('/').filter(Boolean);
  let i = 0;
  const minLen = Math.min(fromParts.length, toParts.length);
  while (i < minLen && fromParts[i] === toParts[i]) i++;
  const up = fromParts.slice(i).map(() => '..');
  return [...up, ...toParts.slice(i)].join('/');
}

function parse(filePath: string): {
  readonly root: string;
  readonly dir: string;
  readonly base: string;
  readonly ext: string;
  readonly name: string;
} {
  const root = isAbsolute(filePath) ? '/' : '';
  const dir = dirname(filePath);
  const base = basename(filePath);
  const ext = extname(base);
  const name = ext ? base.slice(0, -ext.length) : base;
  return { root, dir: dir === '.' && !filePath.includes('/') ? '' : dir, base, ext, name };
}

const pathImpl = {
  sep: '/' as const,
  delimiter: ':' as const,
  normalize,
  resolve,
  join,
  isAbsolute,
  dirname,
  basename,
  extname,
  relative,
  parse,
} as IBrowserPath;
(pathImpl as { posix: IBrowserPath }).posix = pathImpl;
(pathImpl as { win32: IBrowserPath }).win32 = pathImpl;

export const path: IBrowserPath = pathImpl;

export const builtinModules: readonly string[] = [
  '_http_agent', '_http_client', '_http_common', '_http_incoming', '_http_outgoing', '_http_server',
  '_stream_duplex', '_stream_passthrough', '_stream_readable', '_stream_transform', '_stream_wrap', '_stream_writable',
  '_tls_common', '_tls_wrap', 'assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process', 'cluster',
  'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises', 'domain', 'events',
  'fs', 'fs/promises', 'http', 'http2', 'https', 'inspector', 'inspector/promises', 'module', 'net', 'os',
  'path', 'path/posix', 'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline',
  'readline/promises', 'repl', 'sqlite', 'stream', 'stream/consumers', 'stream/promises', 'stream/web',
  'string_decoder', 'sys', 'test', 'timers', 'timers/promises', 'tls', 'trace_events', 'tty', 'url', 'util',
  'util/types', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
];

export default { path, crypto, builtinModules };
