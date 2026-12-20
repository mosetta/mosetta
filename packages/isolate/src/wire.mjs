// Tagged values preserve undefined, binary data and literal objects across an RPC hop.
export function encode(value) {
  return visit(value, new Set());
}
function visit(v, stack) {
  if (v === undefined) return ['u'];
  if (v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return ['i', String(v)];
  if (v instanceof ArrayBuffer || v instanceof Uint8Array) {
    const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : v;
    let str = '';
    for (let i = 0; i < bytes.length; i += 16384) str += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return [v instanceof ArrayBuffer ? 'b' : 'v', btoa(str)];
  }
  if (typeof v !== 'object' || (!Array.isArray(v) && ![null, Object.prototype].includes(Object.getPrototypeOf(v))))
    throw TypeError('Unsupported value in worker transport');
  if (stack.has(v) || stack.size >= 128) throw TypeError('Cyclic or deeply nested worker value');
  if (Object.getOwnPropertySymbols(v).length) throw TypeError('Symbol keys are unsupported');
  stack.add(v);
  try {
    if (Array.isArray(v)) {
      if (Object.keys(v).length !== v.length) throw TypeError('Expected a dense array');
      return ['a', v.map((item) => visit(item, stack))];
    }
    return ['o', Object.entries(v).map(([k, x]) => [k, visit(x, stack)])];
  } finally {
    stack.delete(v);
  }
}
export function decode(x) {
  if (!Array.isArray(x)) return x;
  const [type, data] = x;
  switch (type) {
    case 'u':
      return undefined;
    case 'i':
      return BigInt(data);
    case 'a':
      return data.map(decode);
    case 'o':
      return Object.fromEntries(data.map(([k, v]) => [k, decode(v)]));
    case 'v':
    case 'b': {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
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
