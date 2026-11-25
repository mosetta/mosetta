import { DISALLOWED_BARE_NODE_BUILTINS } from './limits';

/**
 * Renders the self-contained pure-ESM JavaScript source executed inside each `node:worker_threads`
 * isolate via `new Worker(source, { eval: true, workerData, resourceLimits })`.
 *
 * Kept as a generated source string so bundling `@mosetta/dev-runtime` with `esbuild` requires no
 * external worker entry files on disk.
 */
export function renderIsolateWorkerSource(): string {
  const disallowedBareJson = JSON.stringify(DISALLOWED_BARE_NODE_BUILTINS);
  return `import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isBuiltin, registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';

if (!parentPort) {
  throw new Error('Isolate worker must run inside a worker_threads Worker');
}

const ISOLATE_SCHEME = 'mosetta-isolate:///';
const port = parentPort;
const limits = workerData.limits;
const allowedNodeBuiltins = new Set(limits.allowedNodeBuiltins);
const allowedOrigins = new Set(workerData.allowedOrigins);
const disallowedBareBuiltins = new Set(${disallowedBareJson});
const staticEnv = workerData.staticEnv ?? {};
const hasGlobalOutbound = Boolean(workerData.hasGlobalOutbound);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const LIMIT_TAG_RE = /\\[MOSETTA_LIMIT:([A-Z_]+)\\]\\s*([^\\n]*)/;
const VALID_LIMIT_CODES = new Set([
  'DISALLOWED_IMPORT',
  'DISALLOWED_PROCESS_ENV',
  'DISALLOWED_RUNTIME_WASM',
  'CPU_LIMIT_EXCEEDED',
  'WALL_TIMEOUT',
  'SUBREQUEST_LIMIT_EXCEEDED',
  'MEMORY_LIMIT_EXCEEDED',
  'BLOCKED_INTERNAL_FETCH',
]);

const requestStateStorage = new AsyncLocalStorage();
const activeAbortControllers = new Map();
const activeResponseReaders = new Map();
const pendingCaps = new Map();
const activeCapStreams = new Map();
let nextCapId = 1;

function makeLimitError(code, message, status = 500, details = undefined) {
  const state = requestStateStorage.getStore();
  if (state && !state.violation) {
    state.violation = { code, message, status, details };
  }
  const err = new Error('[MOSETTA_LIMIT:' + code + '] ' + message);
  err.mosettaLimitCode = code;
  err.mosettaLimitStatus = status;
  if (details !== undefined) err.mosettaLimitDetails = details;
  return err;
}

function extractLimitViolation(error, state) {
  if (error && typeof error === 'object') {
    const code = error.mosettaLimitCode;
    if (typeof code === 'string' && VALID_LIMIT_CODES.has(code)) {
      const raw = error instanceof Error ? error.message : String(error);
      const parsed = LIMIT_TAG_RE.exec(raw);
      return {
        code,
        message: parsed && parsed[2] ? parsed[2].trim() : raw,
        status: typeof error.mosettaLimitStatus === 'number'
          ? error.mosettaLimitStatus
          : code === 'WALL_TIMEOUT' ? 504 : 500,
        details: error.mosettaLimitDetails,
      };
    }
  }
  const text = error instanceof Error ? error.message : String(error);
  const parsed = LIMIT_TAG_RE.exec(text);
  if (parsed && VALID_LIMIT_CODES.has(parsed[1])) {
    const code = parsed[1];
    return {
      code,
      message: parsed[2] ? parsed[2].trim() : text,
      status: code === 'WALL_TIMEOUT' ? 504 : 500,
      details: undefined,
    };
  }
  if (state && state.violation) {
    return state.violation;
  }
  return null;
}

function isBlockedIpv4(a, b) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isBlockedInternalUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  if (allowedOrigins.has(url.origin)) return false;

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost) return true;

  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const ipv6 = rawHost.slice(1, -1);
    if (ipv6 === '::' || ipv6 === '::1') return true;
    if (/^fe[89ab][0-9a-f]:/i.test(ipv6) || /^f[cd][0-9a-f]{2}:/i.test(ipv6)) return true;
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16);
      return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff);
    }
    const mappedDot = /^::ffff:(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(ipv6);
    if (mappedDot) {
      return isBlockedIpv4(Number(mappedDot[1]), Number(mappedDot[2]));
    }
    if (/^(?:0+:)*0*(?::0*)?[01]$/.test(ipv6)) return true;
    return false;
  }

  const host = rawHost.replace(/\\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.docker.internal')) return true;
  if (!host.includes('.')) return true;

  const ipv4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(host);
  if (ipv4) {
    return isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]));
  }
  return false;
}

function isNodeInternalCaller() {
  const prevPrepare = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = (_, stack) => stack;
    const holder = {};
    Error.captureStackTrace(holder, isNodeInternalCaller);
    const frames = holder.stack;
    const caller = frames && frames[1];
    if (!caller) return false;
    const file = caller.getFileName() || '';
    return file.startsWith('node:');
  } finally {
    Error.prepareStackTrace = prevPrepare;
  }
}

// 1. Lock WebAssembly BEFORE importing user code.
const RealWasmModule = WebAssembly.Module;
const RealWasmInstantiate = WebAssembly.instantiate;
const RealWasmCompile = WebAssembly.compile;
const RealWasmCompileStreaming = WebAssembly.compileStreaming;
const RealWasmInstantiateStreaming = WebAssembly.instantiateStreaming;

const virtualSourceByUrl = new Map();
for (const [relPath, source] of Object.entries(workerData.jsModules ?? {})) {
  virtualSourceByUrl.set(ISOLATE_SCHEME + relPath, source);
}

const declaredWasmByUrl = new Map();
for (const [relPath, bytes] of Object.entries(workerData.wasmModules ?? {})) {
  const compiled = new RealWasmModule(bytes);
  declaredWasmByUrl.set(ISOLATE_SCHEME + relPath, compiled);
}

const DECLARED_WASM_SYMBOL = Symbol.for('mosetta.dev.declaredWasm');
Object.defineProperty(globalThis, DECLARED_WASM_SYMBOL, {
  value(url) {
    const mod = declaredWasmByUrl.get(url);
    if (!mod) {
      throw makeLimitError('DISALLOWED_RUNTIME_WASM', 'Declared WebAssembly module not found: ' + url);
    }
    return mod;
  },
  writable: false,
  enumerable: false,
  configurable: false,
});

const RUNTIME_WASM_MSG = 'Runtime WebAssembly compilation is disallowed (CF ∩ VPS intersection); declare .wasm modules in IWorkerCode.modules';

function GuardedWasmModule(bytes) {
  if (isNodeInternalCaller()) {
    return new RealWasmModule(bytes);
  }
  throw makeLimitError('DISALLOWED_RUNTIME_WASM', RUNTIME_WASM_MSG);
}
Object.defineProperty(GuardedWasmModule, Symbol.hasInstance, {
  value(instance) {
    return instance instanceof RealWasmModule;
  },
});
GuardedWasmModule.exports = RealWasmModule.exports;
GuardedWasmModule.imports = RealWasmModule.imports;
GuardedWasmModule.customSections = RealWasmModule.customSections;

function guardedWasmInstantiate(moduleOrBytes, importObject) {
  if (moduleOrBytes instanceof RealWasmModule || isNodeInternalCaller()) {
    return RealWasmInstantiate(moduleOrBytes, importObject);
  }
  return Promise.reject(makeLimitError('DISALLOWED_RUNTIME_WASM', RUNTIME_WASM_MSG));
}

function guardedWasmCompile(bytes) {
  if (isNodeInternalCaller()) {
    return RealWasmCompile(bytes);
  }
  return Promise.reject(makeLimitError('DISALLOWED_RUNTIME_WASM', RUNTIME_WASM_MSG));
}

function guardedWasmCompileStreaming(source) {
  if (isNodeInternalCaller() && typeof RealWasmCompileStreaming === 'function') {
    return RealWasmCompileStreaming(source);
  }
  return Promise.reject(makeLimitError('DISALLOWED_RUNTIME_WASM', RUNTIME_WASM_MSG));
}

function guardedWasmInstantiateStreaming(source, importObject) {
  if (isNodeInternalCaller() && typeof RealWasmInstantiateStreaming === 'function') {
    return RealWasmInstantiateStreaming(source, importObject);
  }
  return Promise.reject(makeLimitError('DISALLOWED_RUNTIME_WASM', RUNTIME_WASM_MSG));
}

Object.defineProperty(WebAssembly, 'Module', {
  value: GuardedWasmModule,
  writable: false,
  configurable: false,
});
Object.defineProperty(WebAssembly, 'instantiate', {
  value: guardedWasmInstantiate,
  writable: false,
  configurable: false,
});
Object.defineProperty(WebAssembly, 'compile', {
  value: guardedWasmCompile,
  writable: false,
  configurable: false,
});
Object.defineProperty(WebAssembly, 'compileStreaming', {
  value: guardedWasmCompileStreaming,
  writable: false,
  configurable: false,
});
Object.defineProperty(WebAssembly, 'instantiateStreaming', {
  value: guardedWasmInstantiateStreaming,
  writable: false,
  configurable: false,
});

// 2. Register module.registerHooks({ resolve, load }) to serve virtual in-RAM isolate modules & declared .wasm.
function stripQueryAndHash(raw) {
  const qIdx = raw.indexOf('?');
  const hIdx = raw.indexOf('#');
  let cut = raw.length;
  if (qIdx !== -1 && qIdx < cut) cut = qIdx;
  if (hIdx !== -1 && hIdx < cut) cut = hIdx;
  return raw.slice(0, cut);
}

function validateIsolateUrl(url) {
  const rel = stripQueryAndHash(url.slice(ISOLATE_SCHEME.length));
  if (!rel || rel.startsWith('/') || rel.includes('\\\\') || rel.includes('\\0')) {
    throw makeLimitError(
      'DISALLOWED_IMPORT',
      'Import "' + url + '" escapes isolate directory (CF ∩ VPS intersection)',
      500,
      { specifier: url },
    );
  }
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.' || seg === '..') {
      throw makeLimitError(
        'DISALLOWED_IMPORT',
        'Import "' + url + '" escapes isolate directory (CF ∩ VPS intersection)',
        500,
        { specifier: url },
      );
    }
  }
}

function resolveVirtualRelative(specifier, parentUrl) {
  if (specifier.includes('\\\\') || specifier.includes('\\0')) {
    throw makeLimitError(
      'DISALLOWED_IMPORT',
      'Import "' + specifier + '" escapes isolate directory (CF ∩ VPS intersection)',
      500,
      { specifier },
    );
  }
  const rawPath = stripQueryAndHash(specifier);
  const parentRel = stripQueryAndHash(parentUrl.slice(ISOLATE_SCHEME.length));
  const parentDir = path.posix.dirname(parentRel);
  const stack = parentDir === '.' || parentDir === '' ? [] : parentDir.split('/').filter(Boolean);

  for (const seg of rawPath.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) {
        throw makeLimitError(
          'DISALLOWED_IMPORT',
          'Import "' + specifier + '" escapes isolate directory (CF ∩ VPS intersection)',
          500,
          { specifier },
        );
      }
      stack.pop();
    } else {
      stack.push(seg);
    }
  }

  if (stack.length === 0) {
    throw makeLimitError(
      'DISALLOWED_IMPORT',
      'Import "' + specifier + '" escapes isolate directory (CF ∩ VPS intersection)',
      500,
      { specifier },
    );
  }

  return ISOLATE_SCHEME + stack.join('/');
}

function isDisallowedSpecifier(specifier) {
  if (
    specifier.startsWith('./')
    || specifier.startsWith('../')
    || specifier.startsWith('file://')
    || specifier.startsWith(ISOLATE_SCHEME)
  ) {
    return false;
  }
  if (
    specifier.startsWith('cloudflare:')
    || specifier.startsWith('deno:')
    || specifier.startsWith('bun:')
    || specifier.startsWith('http://')
    || specifier.startsWith('https://')
  ) {
    return true;
  }
  if (specifier.startsWith('node:')) {
    return !allowedNodeBuiltins.has(specifier);
  }
  if (disallowedBareBuiltins.has(specifier)) {
    return true;
  }
  return isBuiltin(specifier);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL && context.parentURL.startsWith('node:')) {
      return nextResolve(specifier, context);
    }

    if (isDisallowedSpecifier(specifier)) {
      throw makeLimitError(
        'DISALLOWED_IMPORT',
        'Import "' + specifier + '" is disallowed (CF ∩ VPS intersection): only relative isolate modules and allowed node:* built-ins may be imported',
        500,
        { specifier },
      );
    }

    if (specifier.startsWith('file://')) {
      throw makeLimitError(
        'DISALLOWED_IMPORT',
        'Import "' + specifier + '" escapes isolate directory (CF ∩ VPS intersection)',
        500,
        { specifier },
      );
    }

    if (specifier.startsWith('node:') && allowedNodeBuiltins.has(specifier)) {
      return nextResolve(specifier, context);
    }

    if (specifier.startsWith(ISOLATE_SCHEME)) {
      validateIsolateUrl(specifier);
      if (virtualSourceByUrl.has(specifier) || declaredWasmByUrl.has(specifier)) {
        return { url: specifier, shortCircuit: true, format: 'module' };
      }
      const notFound = new Error('Cannot find module "' + specifier + '"');
      notFound.code = 'ERR_MODULE_NOT_FOUND';
      throw notFound;
    }

    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL && context.parentURL.startsWith(ISOLATE_SCHEME)) {
      const candidateUrl = resolveVirtualRelative(specifier, context.parentURL);
      if (virtualSourceByUrl.has(candidateUrl) || declaredWasmByUrl.has(candidateUrl)) {
        return { url: candidateUrl, shortCircuit: true, format: 'module' };
      }
      const notFound = new Error('Cannot find isolate module "' + specifier + '"');
      notFound.code = 'ERR_MODULE_NOT_FOUND';
      throw notFound;
    }

    const bareUrl = ISOLATE_SCHEME + specifier;
    if (virtualSourceByUrl.has(bareUrl) || declaredWasmByUrl.has(bareUrl)) {
      return { url: bareUrl, shortCircuit: true, format: 'module' };
    }

    throw makeLimitError(
      'DISALLOWED_IMPORT',
      'Import "' + specifier + '" is disallowed (CF ∩ VPS intersection): only relative isolate modules and allowed node:* built-ins may be imported',
      500,
      { specifier },
    );
  },

  load(url, context, nextLoad) {
    if (declaredWasmByUrl.has(url)) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export default globalThis[Symbol.for("mosetta.dev.declaredWasm")](' + JSON.stringify(url) + ');\\n',
      };
    }
    if (virtualSourceByUrl.has(url)) {
      return {
        format: 'module',
        shortCircuit: true,
        source: virtualSourceByUrl.get(url),
      };
    }
    return nextLoad(url, context);
  },
});

// 3. Restrict process.env and hide globalThis.Deno.
const envTarget = Object.freeze({ NODE_ENV: 'development' });
const envProxy = new Proxy(envTarget, {
  get(target, prop, receiver) {
    if (typeof prop === 'symbol') {
      return Reflect.get(target, prop, receiver);
    }
    if (prop === 'NODE_ENV') {
      return 'development';
    }
    if (isNodeInternalCaller() || limits.enforceProcessEnv === false) {
      return undefined;
    }
    throw makeLimitError(
      'DISALLOWED_PROCESS_ENV',
      'Reading process.env.' + String(prop) + ' is disallowed (CF ∩ VPS intersection); use DI SECRETS instead',
      500,
      { key: String(prop) },
    );
  },
  set(_target, prop) {
    if (isNodeInternalCaller()) {
      return false;
    }
    throw makeLimitError(
      'DISALLOWED_PROCESS_ENV',
      'Writing process.env.' + String(prop) + ' is disallowed (CF ∩ VPS intersection); use DI SECRETS instead',
      500,
      { key: String(prop) },
    );
  },
  deleteProperty(_target, prop) {
    if (isNodeInternalCaller()) {
      return false;
    }
    throw makeLimitError(
      'DISALLOWED_PROCESS_ENV',
      'Deleting process.env.' + String(prop) + ' is disallowed (CF ∩ VPS intersection); use DI SECRETS instead',
      500,
      { key: String(prop) },
    );
  },
  has(_target, prop) {
    return prop === 'NODE_ENV';
  },
  ownKeys() {
    return ['NODE_ENV'];
  },
  getOwnPropertyDescriptor(target, prop) {
    if (prop === 'NODE_ENV') {
      return Object.getOwnPropertyDescriptor(target, 'NODE_ENV');
    }
    return undefined;
  },
});

Object.defineProperty(process, 'env', {
  value: envProxy,
  writable: false,
  configurable: false,
});

Object.defineProperty(globalThis, 'Deno', {
  value: undefined,
  writable: false,
  configurable: false,
});

if (typeof globalThis.self === 'undefined') {
  Object.defineProperty(globalThis, 'self', {
    value: globalThis,
    writable: true,
    configurable: true,
  });
}

// 4. Capability RPC helpers over parentPort.
function sendCapRpc(reqId, binding, kind, op, args) {
  const capId = nextCapId++;
  return new Promise((resolve, reject) => {
    pendingCaps.set(capId, { resolve, reject, kind });
    port.postMessage({
      type: 'cap-req',
      capId,
      reqId,
      binding,
      kind,
      op,
      args,
    });
  });
}

function buildResponseFromPayload(payload) {
  const status = payload.status;
  const headers = new Headers(payload.headers || []);
  const body = NULL_BODY_STATUSES.has(status) || payload.body === null || payload.body === undefined
    ? null
    : payload.body;
  return new Response(body, {
    status,
    statusText: payload.statusText || '',
    headers,
  });
}

function makeStoreProxy(reqId, binding) {
  return {
    async get(key) {
      const res = await sendCapRpc(reqId, binding, 'store', 'get', { key });
      return buildResponseFromPayload(res);
    },
    async conditionalGet(key, etag) {
      const res = await sendCapRpc(reqId, binding, 'store', 'conditionalGet', { key, etag: etag ?? null });
      return buildResponseFromPayload(res);
    },
    async list(prefix) {
      return sendCapRpc(reqId, binding, 'store', 'list', { prefix });
    },
    async put(key, body, meta) {
      const isText = typeof body === 'string';
      const payloadBody = isText
        ? body
        : body instanceof Uint8Array
          ? body
          : new Uint8Array(body);
      const res = await sendCapRpc(reqId, binding, 'store', 'put', {
        key,
        body: payloadBody,
        isText,
        meta,
      });
      return buildResponseFromPayload(res);
    },
    async delete(key) {
      const res = await sendCapRpc(reqId, binding, 'store', 'delete', { key });
      return buildResponseFromPayload(res);
    },
  };
}

function makeSecretsProxy(reqId, binding) {
  return {
    async get(name) {
      return sendCapRpc(reqId, binding, 'secrets', 'get', { name });
    },
  };
}

function makeDatabaseProxy(reqId, binding) {
  return {
    query(sql, params) {
      return sendCapRpc(reqId, binding, 'database', 'query', { sql, params });
    },
    batch(statements) {
      return sendCapRpc(reqId, binding, 'database', 'batch', { statements });
    },
    migrate(migrations) {
      return sendCapRpc(reqId, binding, 'database', 'migrate', { migrations });
    },
  };
}

async function callFetchCapability(reqId, binding, input, init) {
  const req = input instanceof Request
    ? (init ? new Request(input, init) : input)
    : new Request(input, init);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
  const body = hasBody ? new Uint8Array(await req.arrayBuffer()) : null;
  return sendCapRpc(reqId, binding, 'fetch', 'fetch', {
    method: req.method,
    url: req.url,
    headers: [...req.headers.entries()],
    body,
  });
}

function makeFetchProxy(reqId, binding) {
  return {
    fetch(input, init) {
      return callFetchCapability(reqId, binding, input, init);
    },
  };
}

function buildBindings(reqId, manifest) {
  const bindings = { ...(manifest?.data ?? {}) };
  for (const cap of manifest?.caps ?? []) {
    if (cap.kind === 'store') bindings[cap.name] = makeStoreProxy(reqId, cap.name);
    else if (cap.kind === 'secrets') bindings[cap.name] = makeSecretsProxy(reqId, cap.name);
    else if (cap.kind === 'database') bindings[cap.name] = makeDatabaseProxy(reqId, cap.name);
    else if (cap.kind === 'fetch') bindings[cap.name] = makeFetchProxy(reqId, cap.name);
  }
  return bindings;
}

// 5. Wrap globalThis.fetch with subrequest counter + SSRF / globalOutbound guard.
const rawFetch = globalThis.fetch.bind(globalThis);

function guardedFetch(input, init) {
  const rawUrl = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url;

  const state = requestStateStorage.getStore();
  if (state) {
    state.subrequests += 1;
    if (state.subrequests > limits.maxSubrequests) {
      return Promise.reject(makeLimitError(
        'SUBREQUEST_LIMIT_EXCEEDED',
        'Exceeded max ' + limits.maxSubrequests + ' external subrequests per request (CF ∩ VPS intersection)',
        500,
        { subrequests: state.subrequests, maxSubrequests: limits.maxSubrequests },
      ));
    }
  }

  if (hasGlobalOutbound) {
    return callFetchCapability(state ? state.id : null, '__GLOBAL_OUTBOUND__', input, init);
  }

  if (limits.enforceSsrf && isBlockedInternalUrl(rawUrl)) {
    return Promise.reject(makeLimitError(
      'BLOCKED_INTERNAL_FETCH',
      'Blocked internal network fetch (SSRF guard, CF ∩ VPS intersection): ' + rawUrl,
      500,
      { url: rawUrl },
    ));
  }

  return rawFetch(input, init);
}

Object.defineProperty(globalThis, 'fetch', {
  value: guardedFetch,
  writable: false,
  configurable: false,
});

// 6. Message handler for host -> worker capability responses, aborts, and requests.
let entryFetch = null;

function handleCapMessage(msg) {
  if (msg.type === 'cap-res') {
    const pending = pendingCaps.get(msg.capId);
    if (!pending) return;
    pendingCaps.delete(msg.capId);
    if (!msg.ok) {
      const err = new Error(msg.error?.message || 'Capability call failed');
      if (msg.error?.name) err.name = msg.error.name;
      pending.reject(err);
      return;
    }
    pending.resolve(msg.value);
    return;
  }

  if (msg.type === 'cap-res-head') {
    const pending = pendingCaps.get(msg.capId);
    if (!pending) return;
    pendingCaps.delete(msg.capId);
    const headers = new Headers(msg.headers || []);
    if (!msg.hasBody || NULL_BODY_STATUSES.has(msg.status)) {
      pending.resolve(new Response(null, {
        status: msg.status,
        statusText: msg.statusText || '',
        headers,
      }));
      return;
    }
    const stream = new ReadableStream({
      start(controller) {
        activeCapStreams.set(msg.capId, controller);
      },
      cancel() {
        activeCapStreams.delete(msg.capId);
        port.postMessage({ type: 'cap-cancel', capId: msg.capId });
      },
    });
    pending.resolve(new Response(stream, {
      status: msg.status,
      statusText: msg.statusText || '',
      headers,
    }));
    return;
  }

  if (msg.type === 'cap-res-chunk') {
    const controller = activeCapStreams.get(msg.capId);
    if (controller) {
      try {
        controller.enqueue(msg.chunk);
      } catch {
        activeCapStreams.delete(msg.capId);
      }
    }
    return;
  }

  if (msg.type === 'cap-res-end') {
    const controller = activeCapStreams.get(msg.capId);
    if (controller) {
      activeCapStreams.delete(msg.capId);
      try {
        controller.close();
      } catch {
        // Ignore already closed stream.
      }
    }
    return;
  }

  if (msg.type === 'cap-res-err') {
    const controller = activeCapStreams.get(msg.capId);
    if (controller) {
      activeCapStreams.delete(msg.capId);
      try {
        controller.error(new Error(msg.message || 'Capability stream failed'));
      } catch {
        // Ignore already errored stream.
      }
    }
  }
}

async function handleRequest(msg) {
  const id = msg.id;
  const ac = new AbortController();
  activeAbortControllers.set(id, ac);
  const state = { id, subrequests: 0, violation: null };
  let headSent = false;

  try {
    await requestStateStorage.run(state, async () => {
      const reqInit = {
        method: msg.method,
        headers: msg.headers || [],
        signal: ac.signal,
      };
      if (msg.body !== null && msg.body !== undefined && msg.method !== 'GET' && msg.method !== 'HEAD') {
        reqInit.body = msg.body;
      }
      const req = new Request(msg.url, reqInit);
      const proxyBindings = buildBindings(id, msg.manifest);
      const ctx = {
        props: { bindings: proxyBindings },
        waitUntil(promise) {
          Promise.resolve(promise).catch(() => {});
        },
      };

      const elu0 = performance.eventLoopUtilization();
      const res = await entryFetch(req, staticEnv, ctx);
      const cpuMs = performance.eventLoopUtilization(elu0).active;

      if (state.violation && res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        port.postMessage({
          type: 'req-err',
          id,
          limitCode: state.violation.code,
          message: state.violation.message,
          status: state.violation.status,
          details: state.violation.details,
        });
        return;
      }

      if (cpuMs > limits.maxCpuMs) {
        await res.body?.cancel().catch(() => {});
        port.postMessage({
          type: 'req-err',
          id,
          limitCode: 'CPU_LIMIT_EXCEEDED',
          message: 'Request exceeded ' + limits.maxCpuMs + 'ms active CPU limit (' + cpuMs.toFixed(1) + 'ms, CF ∩ VPS intersection)',
          status: 500,
          details: { cpuMs, maxCpuMs: limits.maxCpuMs },
        });
        return;
      }

      const isNullBody = NULL_BODY_STATUSES.has(res.status) || res.body === null;
      headSent = true;
      port.postMessage({
        type: 'res-head',
        id,
        status: res.status,
        statusText: res.statusText || '',
        headers: [...res.headers.entries()],
        hasBody: !isNullBody,
        cpuMs,
        subrequests: state.subrequests,
      });

      if (isNullBody) {
        return;
      }

      const reader = res.body.getReader();
      activeResponseReaders.set(id, reader);
      const textEncoder = new TextEncoder();

      while (true) {
        const next = await reader.read();
        const streamCpuMs = performance.eventLoopUtilization(elu0).active;
        if (streamCpuMs > limits.maxCpuMs) {
          await reader.cancel().catch(() => {});
          port.postMessage({
            type: 'res-err',
            id,
            limitCode: 'CPU_LIMIT_EXCEEDED',
            message: 'Request stream exceeded ' + limits.maxCpuMs + 'ms active CPU limit (' + streamCpuMs.toFixed(1) + 'ms, CF ∩ VPS intersection)',
            status: 500,
            details: { cpuMs: streamCpuMs, maxCpuMs: limits.maxCpuMs },
          });
          return;
        }
        if (next.done) {
          port.postMessage({ type: 'res-end', id });
          return;
        }
        const chunk = next.value instanceof Uint8Array
          ? next.value
          : typeof next.value === 'string'
            ? textEncoder.encode(next.value)
            : next.value instanceof ArrayBuffer
              ? new Uint8Array(next.value)
              : ArrayBuffer.isView(next.value)
                ? new Uint8Array(next.value.buffer, next.value.byteOffset, next.value.byteLength)
                : textEncoder.encode(String(next.value));
        port.postMessage({ type: 'res-chunk', id, chunk });
      }
    });
  } catch (err) {
    const violation = extractLimitViolation(err, state);
    if (headSent) {
      port.postMessage({
        type: 'res-err',
        id,
        limitCode: violation?.code,
        message: violation?.message ?? (err instanceof Error ? err.message : String(err)),
        status: violation?.status ?? 500,
        details: violation?.details,
      });
    } else {
      port.postMessage({
        type: 'req-err',
        id,
        limitCode: violation?.code,
        name: err instanceof Error ? err.name : 'Error',
        message: violation?.message ?? (err instanceof Error ? err.message : String(err)),
        status: violation?.status ?? 500,
        details: violation?.details,
      });
    }
  } finally {
    activeAbortControllers.delete(id);
    activeResponseReaders.delete(id);
  }
}

port.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'req') {
    void handleRequest(msg);
    return;
  }
  if (msg.type === 'abort') {
    const ac = activeAbortControllers.get(msg.id);
    if (ac) ac.abort(new DOMException('The operation was aborted.', 'AbortError'));
    const reader = activeResponseReaders.get(msg.id);
    if (reader) {
      activeResponseReaders.delete(msg.id);
      void reader.cancel().catch(() => {});
    }
    return;
  }
  handleCapMessage(msg);
});

// 7. Import the isolate entry module ONCE during warm-up (before request ELU metering starts).
try {
  const entryUrl = ISOLATE_SCHEME + workerData.mainModule;
  validateIsolateUrl(entryUrl);
  if (!virtualSourceByUrl.has(entryUrl)) {
    throw new Error('Isolate main module "' + workerData.mainModule + '" is missing');
  }
  const userMod = await import(entryUrl);
  const defaultExport = userMod.default;
  entryFetch = typeof defaultExport?.fetch === 'function'
    ? defaultExport.fetch.bind(defaultExport)
    : typeof userMod.fetch === 'function'
      ? userMod.fetch.bind(userMod)
      : typeof defaultExport === 'function'
        ? defaultExport
        : null;
  if (!entryFetch) {
    throw new Error('Isolate main module "' + workerData.mainModule + '" must default-export { fetch(request, env, ctx) }');
  }
  port.postMessage({ type: 'ready' });
} catch (err) {
  const violation = extractLimitViolation(err, null);
  port.postMessage({
    type: 'boot-err',
    limitCode: violation?.code,
    name: err instanceof Error ? err.name : 'Error',
    message: violation?.message ?? (err instanceof Error ? err.message : String(err)),
    status: violation?.status ?? 500,
    details: violation?.details,
  });
}
`;
}
