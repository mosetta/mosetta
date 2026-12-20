// Worker isolate runtime guards: WebAssembly lockdown, process.env/Deno restrictions, and guarded fetch.

export const WORKER_WASM_GUARD_SOURCE = `// 1. Lock WebAssembly BEFORE importing user code.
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

Object.defineProperty(WebAssembly, 'Module', { value: GuardedWasmModule, writable: false, configurable: false });
Object.defineProperty(WebAssembly, 'instantiate', { value: guardedWasmInstantiate, writable: false, configurable: false });
Object.defineProperty(WebAssembly, 'compile', { value: guardedWasmCompile, writable: false, configurable: false });
Object.defineProperty(WebAssembly, 'compileStreaming', { value: guardedWasmCompileStreaming, writable: false, configurable: false });
Object.defineProperty(WebAssembly, 'instantiateStreaming', { value: guardedWasmInstantiateStreaming, writable: false, configurable: false });`;

export const WORKER_ENV_GUARD_SOURCE = `// 3. Restrict process.env and hide globalThis.Deno.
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

Object.defineProperty(process, 'env', { value: envProxy, writable: false, configurable: false });
Object.defineProperty(globalThis, 'Deno', { value: undefined, writable: false, configurable: false });

if (typeof globalThis.self === 'undefined') {
  Object.defineProperty(globalThis, 'self', { value: globalThis, writable: true, configurable: true });
}`;

export const WORKER_FETCH_GUARD_SOURCE = `// 5. Wrap globalThis.fetch with subrequest counter + SSRF / globalOutbound guard.
const rawFetch = globalThis.fetch.bind(globalThis);

function guardedFetch(input, init) {
  if (outboundMode === 'denied') {
    return Promise.reject(createError('Outbound fetch is not permitted for this isolate'));
  }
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

  if (outboundMode === 'capability') {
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

Object.defineProperty(globalThis, 'fetch', { value: guardedFetch, writable: false, configurable: false });`;
