import { limitError as makeLimitError } from './node-wire.mjs';

export function installGuards(limits, isNodeInternalCaller, RealWasmModule) {
  const RealWasmInstantiate = WebAssembly.instantiate;
  const RealWasmCompile = WebAssembly.compile;
  const RealWasmCompileStreaming = WebAssembly.compileStreaming;
  const RealWasmInstantiateStreaming = WebAssembly.instantiateStreaming;
  const RUNTIME_WASM_MSG = 'Runtime WebAssembly compilation is disallowed; declare .wasm modules in modules';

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
  Object.defineProperty(WebAssembly, 'instantiateStreaming', { value: guardedWasmInstantiateStreaming, writable: false, configurable: false });
  // Restrict process.env and hide globalThis.Deno.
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
        'Reading process.env.' + String(prop) + ' is disallowed',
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
        'Writing process.env.' + String(prop) + ' is disallowed',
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
        'Deleting process.env.' + String(prop) + ' is disallowed',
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
  }
}
