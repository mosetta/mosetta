// Tagged values preserve undefined, binary data and literal objects across an RPC hop.
function base64(bytes) {
  if (Uint8Array.prototype.toBase64) return Uint8Array.prototype.toBase64.call(bytes);
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let str = '';
  for (let i = 0; i < bytes.length; i += 16384) str += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(str);
}
export function unbase64(data) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(data);
  // A Buffer may share a slab. Never expose the backing store to user code.
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(data, 'base64'));
  const str = atob(data);
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
  return bytes;
}
export function encode(value) {
  return visit(value, new Set());
}
function visit(v, stack, writer) {
  if (v === undefined) return ['u'];
  if (v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return ['i', String(v)];
  if (v instanceof ArrayBuffer || v instanceof Uint8Array) {
    const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : v;
    return [v instanceof ArrayBuffer ? 'b' : 'v', writer ? writer.bytes(bytes) : base64(bytes)];
  }
  if (typeof v !== 'object' || (!Array.isArray(v) && ![null, Object.prototype].includes(Object.getPrototypeOf(v))))
    throw TypeError('Unsupported value in worker transport');
  if (stack.has(v) || stack.size >= 128) throw TypeError('Cyclic or deeply nested worker value');
  // Workerd adds a non-enumerable disposal hook to the outer RPC result.
  // Never invoke or transfer it. User-defined symbol data remains unsupported.
  for (const key of Object.getOwnPropertySymbols(v)) {
    const descriptor = Object.getOwnPropertyDescriptor(v, key);
    if (key !== Symbol.dispose || descriptor.enumerable || typeof descriptor.value !== 'function')
      throw TypeError('Symbol keys are unsupported');
  }
  stack.add(v);
  try {
    if (Array.isArray(v)) {
      if (Object.keys(v).length !== v.length) throw TypeError('Expected a dense array');
      return ['a', v.map((item) => visit(item, stack, writer))];
    }
    return ['o', Object.entries(v).map(([k, x]) => [k, visit(x, stack, writer)])];
  } finally {
    stack.delete(v);
  }
}
export function decode(x) {
  return restore(x);
}
function restore(x, read) {
  if (!Array.isArray(x)) return x;
  const [type, data] = x;
  switch (type) {
    case 'u':
      return undefined;
    case 'i':
      return BigInt(data);
    case 'a':
      return data.map((v) => restore(v, read));
    case 'o':
      return Object.fromEntries(data.map(([k, v]) => [k, restore(v, read)]));
    case 'v':
    case 'b': {
      if (typeof data !== 'string' && !read) throw Error('Invalid RPC byte tag');
      const bytes = typeof data === 'string' ? unbase64(data) : read(data);
      return type === 'b' ? bytes.buffer : bytes;
    }
    default:
      throw Error('Unsupported wire type');
  }
}
export function headersOf(headers) {
  const connection = (headers.get('connection') ?? '').split(',').map((name) => name.trim().toLowerCase());
  const values = Array.from(headers).filter(
    ([k]) =>
      ![
        ...connection,
        'connection',
        'proxy-connection',
        'proxy-authorization',
        'proxy-authenticate',
        'te',
        'trailer',
        'keep-alive',
        'transfer-encoding',
        'upgrade',
        'content-length',
        'set-cookie',
        'x-mosetta-runner-outcome',
        'x-mosetta-runner-meta',
      ].includes(k.toLowerCase())
  );
  for (const cookie of headers.getSetCookie?.() ?? headers.getAll?.('Set-Cookie') ?? [])
    values.push(['set-cookie', cookie]);
  return values;
}

// Keep tagged JSON for ordinary values. A binary message starts with NUL,
// version 1 and a big-endian uint32 JSON length. Numeric byte tags consume
// consecutive ranges of the tail, in traversal order. No user-supplied offsets.
const prefix = 6;
const rawThreshold = 4096;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
function textLength(text) {
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(text);
  return /[^\x00-\x7f]/.test(text) ? encoder.encode(text).length : text.length;
}

// The public budget stays identical to the original tagged representation.
// A decimal length replaces the quoted base64 string in the JSON descriptor.
function adjustment(length) {
  return 2 + 4 * Math.ceil(length / 3) - String(length).length;
}

export class PacketLimitError extends RangeError {}

export class PacketWriter {
  parts = [];
  chunks = [];
  rawSize = 0;

  constructor(limit, list = true) {
    this.list = list;
    this.remaining = limit - (list ? 2 : 0);
  }
  charge(size) {
    this.remaining -= size;
    if (this.remaining < 0) throw new PacketLimitError('RPC size limit');
  }
  bytes(value) {
    if (value.length < rawThreshold) return base64(value);
    this.charge(adjustment(value.length));
    // Snapshot now, before a getter or the next invocation can mutate a view.
    this.chunks.push(new Uint8Array(value));
    this.rawSize += value.length;
    return value.length;
  }
  push(value) {
    const stack = typeof value === 'object' && value !== null ? new Set() : null;
    const text = JSON.stringify(visit(value, stack, this));
    this.charge(textLength(text) + (this.parts.length ? 1 : 0));
    this.parts.push(text);
  }
  finish() {
    const text = this.list ? '[' + this.parts.join(',') + ']' : this.parts[0];
    if (!this.rawSize) return text;
    const json = encoder.encode(text);
    const data = new Uint8Array(prefix + json.length + this.rawSize);
    data[1] = 1;
    new DataView(data.buffer).setUint32(2, json.length);
    data.set(json, prefix);
    let offset = prefix + json.length;
    for (const chunk of this.chunks) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    return data;
  }
}

export function pack(value, limit = Infinity) {
  const writer = new PacketWriter(limit, false);
  writer.push(value);
  return writer.finish();
}

export function unpack(bytes, limit = Infinity, list = false) {
  const data = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length > limit) throw new PacketLimitError('RPC size limit');
  let json = data;
  let read;
  let offset = data.length;
  if (data[0] === 0) {
    if (data.length < prefix || data[1] !== 1) throw Error('Invalid RPC frame');
    offset = prefix + new DataView(data.buffer, data.byteOffset, data.length).getUint32(2);
    if (offset >= data.length) throw Error('Invalid RPC descriptor');
    json = data.subarray(prefix, offset);
    let charged = json.length;
    read = (size) => {
      if (!Number.isSafeInteger(size) || size <= 0 || size > data.length - offset)
        throw Error('Invalid RPC byte range');
      charged += adjustment(size);
      if (charged > limit) throw new PacketLimitError('RPC size limit');
      const start = offset;
      offset += size;
      return data.slice(start, offset);
    };
  }
  const value = JSON.parse(decoder.decode(json));
  if (list && !Array.isArray(value)) throw Error('Invalid RPC list');
  const result = list ? value.map((v) => restore(v, read)) : restore(value, read);
  if (offset !== data.length) throw Error('Unexpected RPC trailing bytes');
  return result;
}
