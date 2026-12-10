import {
  VPS_CAP_BINDING_HEADER,
  VPS_CAP_BODY_TYPE_HEADER,
  VPS_CAP_ERROR_HEADER,
  VPS_CAP_ETAG_HEADER,
  VPS_CAP_FETCH_HEADERS_HEADER,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_KEY_HEADER,
  VPS_CAP_META_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_PUT_META_HEADER,
  VPS_CAP_TOKEN_HEADER,
} from './edgeRuntimeTypes';

function renderIsolateCodecSnippet(): string {
  return `function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function encodeVal(v) {
  if (v instanceof Uint8Array) return { __mosetta_vps_b64__: bytesToB64(v) };
  if (v instanceof ArrayBuffer) return { __mosetta_vps_b64__: bytesToB64(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { __mosetta_vps_b64__: bytesToB64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (Array.isArray(v)) return v.map(encodeVal);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = encodeVal(val);
    return out;
  }
  return v;
}

function decodeVal(v) {
  if (Array.isArray(v)) return v.map(decodeVal);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && typeof v.__mosetta_vps_b64__ === 'string') return b64ToBytes(v.__mosetta_vps_b64__);
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = decodeVal(val);
    return out;
  }
  return v;
}

function decodeBase64UrlJson(encoded) {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  return JSON.parse(new TextDecoder().decode(b64ToBytes(padded)));
}

async function assertNotCapError(res) {
  if (res.headers.get(${JSON.stringify(VPS_CAP_ERROR_HEADER)}) === '1') {
    const body = await res.json().catch(() => null);
    const message = body?.error?.message ?? ('Capability call failed (' + res.status + ')');
    throw new globalThis.Error(message);
  }
  return res;
}`;
}

function renderStoreProxySnippet(): string {
  return `function makeStoreProxy(token, binding) {
  const baseHeaders = (op) => ({
    ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
    ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
    ${JSON.stringify(VPS_CAP_OP_HEADER)}: op,
  });
  return {
    async get(key) {
      const res = await capFetch({
        method: 'POST',
        headers: { ...baseHeaders('get'), ${JSON.stringify(VPS_CAP_KEY_HEADER)}: key },
      });
      return assertNotCapError(res);
    },
    async conditionalGet(key, etag) {
      const headers = { ...baseHeaders('conditionalGet'), ${JSON.stringify(VPS_CAP_KEY_HEADER)}: key };
      if (etag !== null && etag !== undefined) headers[${JSON.stringify(VPS_CAP_ETAG_HEADER)}] = etag;
      const res = await capFetch({ method: 'POST', headers });
      return assertNotCapError(res);
    },
    async list(prefix) {
      const res = await assertNotCapError(await capFetch({
        method: 'POST',
        headers: { ...baseHeaders('list'), ${JSON.stringify(VPS_CAP_KEY_HEADER)}: prefix },
      }));
      return res.json();
    },
    async put(key, body, meta) {
      const isText = typeof body === 'string';
      const headers = {
        ...baseHeaders('put'),
        ${JSON.stringify(VPS_CAP_KEY_HEADER)}: key,
        ${JSON.stringify(VPS_CAP_BODY_TYPE_HEADER)}: isText ? 'text' : 'binary',
      };
      if (meta !== undefined) headers[${JSON.stringify(VPS_CAP_PUT_META_HEADER)}] = JSON.stringify(meta);
      const res = await capFetch({ method: 'POST', headers, body });
      return assertNotCapError(res);
    },
    async delete(key) {
      const res = await capFetch({
        method: 'POST',
        headers: { ...baseHeaders('delete'), ${JSON.stringify(VPS_CAP_KEY_HEADER)}: key },
      });
      return assertNotCapError(res);
    },
  };
}

function makeTelemetryProxy(token, binding) {
  return {
    async emit(events) {
      const res = await capFetch({
        method: 'POST',
        headers: {
          ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
          ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
          ${JSON.stringify(VPS_CAP_OP_HEADER)}: 'emit',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ events }),
      });
      await assertNotCapError(res);
    },
  };
}`;
}

function renderRpcAndFetchProxiesSnippet(): string {
  return `function makeSecretsProxy(token, binding) {
  return {
    async get(name) {
      const res = await assertNotCapError(await capFetch({
        method: 'POST',
        headers: {
          ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
          ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
          ${JSON.stringify(VPS_CAP_OP_HEADER)}: 'get',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name }),
      }));
      const data = await res.json();
      return data.value ?? null;
    },
  };
}

function makeDatabaseProxy(token, binding) {
  const call = async (op, payload) => {
    const res = await assertNotCapError(await capFetch({
      method: 'POST',
      headers: {
        ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
        ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
        ${JSON.stringify(VPS_CAP_OP_HEADER)}: op,
        'content-type': 'application/json',
      },
      body: JSON.stringify(encodeVal(payload)),
    }));
    return decodeVal(await res.json());
  };
  return {
    query: (sql, params) => call('query', { sql, params }),
    batch: (statements) => call('batch', { statements }),
    migrate: (migrations) => call('migrate', { migrations }),
  };
}

function makeFetchProxy(token, binding) {
  return {
    async fetch(input, init) {
      const req = input instanceof Request ? (init ? new Request(input, init) : input) : new Request(input, init);
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
      const body = hasBody ? await req.arrayBuffer() : undefined;
      const res = await capFetch({
        method: 'POST',
        headers: {
          ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
          ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
          ${JSON.stringify(VPS_CAP_OP_HEADER)}: 'fetch',
          ${JSON.stringify(VPS_CAP_FETCH_METHOD_HEADER)}: req.method,
          ${JSON.stringify(VPS_CAP_FETCH_URL_HEADER)}: req.url,
          ${JSON.stringify(VPS_CAP_FETCH_HEADERS_HEADER)}: JSON.stringify([...req.headers.entries()]),
        },
        ...(body !== undefined ? { body } : {}),
      });
      return assertNotCapError(res);
    },
  };
}

function makeTelemetryProxy(token, binding) {
  return {
    async emit(events) {
      const res = await capFetch({
        method: 'POST',
        headers: {
          ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
          ${JSON.stringify(VPS_CAP_BINDING_HEADER)}: binding,
          ${JSON.stringify(VPS_CAP_OP_HEADER)}: 'emit',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ events }),
      });
      await assertNotCapError(res);
    },
  };
}`;
}

function renderServeSnippet(): string {
  return `function buildBindings(token, manifest) {
  const bindings = { ...(manifest?.data ?? {}) };
  for (const cap of manifest?.caps ?? []) {
    if (cap.kind === 'store') bindings[cap.name] = makeStoreProxy(token, cap.name);
    else if (cap.kind === 'secrets') bindings[cap.name] = makeSecretsProxy(token, cap.name);
    else if (cap.kind === 'database') bindings[cap.name] = makeDatabaseProxy(token, cap.name);
    else if (cap.kind === 'fetch') bindings[cap.name] = makeFetchProxy(token, cap.name);
    else if (cap.kind === 'telemetry') bindings[cap.name] = makeTelemetryProxy(token, cap.name);
  }
  return bindings;
}

Deno.serve(async (request) => {
  const token = request.headers.get(${JSON.stringify(VPS_CAP_TOKEN_HEADER)});
  const metaHeader = request.headers.get(${JSON.stringify(VPS_CAP_META_HEADER)});
  const headers = new Headers(request.headers);
  headers.delete(${JSON.stringify(VPS_CAP_TOKEN_HEADER)});
  headers.delete(${JSON.stringify(VPS_CAP_META_HEADER)});
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const cleanReq = new Request(request.url, {
    method: request.method,
    headers,
    ...(hasBody ? { body: request.body } : {}),
  });

  let manifest = { caps: [], data: {} };
  if (metaHeader) {
    manifest = decodeBase64UrlJson(metaHeader);
  } else if (token) {
    const res = await assertNotCapError(await capFetch({
      method: 'POST',
      headers: {
        ${JSON.stringify(VPS_CAP_TOKEN_HEADER)}: token,
        ${JSON.stringify(VPS_CAP_OP_HEADER)}: 'init',
      },
    }));
    manifest = await res.json();
  }

  const bindings = token ? buildBindings(token, manifest) : {};
  const ctx = {
    props: { bindings },
    waitUntil(promise) {
      globalThis.EdgeRuntime?.waitUntil?.(promise);
    },
  };
  return glue.fetch(cleanReq, STATIC_ENV, ctx);
});`;
}

/** Renders the Deno `index.ts` isolate entrypoint importing `./__mosetta_guard.ts` before `./mosetta_glue.js`. */
export function renderDenoEntrySource(staticEnv: Record<string, unknown>): string {
  const serializedEnv = JSON.stringify(staticEnv);
  return `import { capFetch } from './__mosetta_guard.ts';
import glue from './mosetta_glue.js';

const STATIC_ENV = ${serializedEnv};

${renderIsolateCodecSnippet()}

${renderStoreProxySnippet()}

${renderRpcAndFetchProxiesSnippet()}

${renderServeSnippet()}
`;
}
