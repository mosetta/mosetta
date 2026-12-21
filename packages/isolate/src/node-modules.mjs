import { installGuards } from './node-guards.mjs';
import path from 'node:path';
import { isBuiltin, registerHooks } from 'node:module';
import { workerData } from 'node:worker_threads';
import { limitError as makeLimitError } from './node-wire.mjs';
export const ISOLATE_SCHEME = 'mosetta-isolate:///';
const limits = workerData.limits;
const allowedNodeBuiltins = new Set(limits.allowedNodeBuiltins);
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
// Lock WebAssembly BEFORE importing user code.
const RealWasmModule = WebAssembly.Module;
const declaredWasmByUrl = new Map();
const virtualSourceByUrl = new Map();
for (const [name, source] of Object.entries(workerData.modules)) {
  if (stripQueryAndHash(name) !== name) throw makeLimitError('DISALLOWED_IMPORT', 'Invalid isolate module name');
  validateIsolateUrl(ISOLATE_SCHEME + name);
  if (typeof source === 'string') virtualSourceByUrl.set(ISOLATE_SCHEME + name, source);
  else if (source?.wasm instanceof ArrayBuffer) declaredWasmByUrl.set(ISOLATE_SCHEME + name, new RealWasmModule(source.wasm));
  else throw Error('Expected JavaScript or declared WebAssembly for ' + name);
}

const DECLARED_WASM_SYMBOL = Symbol.for('isolate.declaredWasm');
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

installGuards(limits, isNodeInternalCaller, RealWasmModule);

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
  if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) {
    throw makeLimitError(
      'DISALLOWED_IMPORT',
      'Import "' + url + '" escapes isolate directory',
      500,
      { specifier: url },
    );
  }
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.' || seg === '..') {
      throw makeLimitError(
        'DISALLOWED_IMPORT',
        'Import "' + url + '" escapes isolate directory',
        500,
        { specifier: url },
      );
    }
  }
}

function resolveVirtualRelative(specifier, parentUrl) {
  if (specifier.includes('\\') || specifier.includes('\0')) {
    throw makeLimitError(
      'DISALLOWED_IMPORT',
      'Import "' + specifier + '" escapes isolate directory',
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
          'Import "' + specifier + '" escapes isolate directory',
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
      'Import "' + specifier + '" escapes isolate directory',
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
        'Import "' + specifier + '" is disallowed: only relative isolate modules and allowed node:* built-ins may be imported',
        500,
        { specifier },
      );
    }

    if (specifier.startsWith('file://')) {
      throw makeLimitError(
        'DISALLOWED_IMPORT',
        'Import "' + specifier + '" escapes isolate directory',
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
      const notFound = Error('Cannot find module "' + specifier + '"');
      notFound.code = 'ERR_MODULE_NOT_FOUND';
      throw notFound;
    }

    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL && context.parentURL.startsWith(ISOLATE_SCHEME)) {
      const candidateUrl = resolveVirtualRelative(specifier, context.parentURL);
      if (virtualSourceByUrl.has(candidateUrl) || declaredWasmByUrl.has(candidateUrl)) {
        return { url: candidateUrl, shortCircuit: true, format: 'module' };
      }
      const notFound = Error('Cannot find isolate module "' + specifier + '"');
      notFound.code = 'ERR_MODULE_NOT_FOUND';
      throw notFound;
    }

    const bareUrl = ISOLATE_SCHEME + specifier;
    if (virtualSourceByUrl.has(bareUrl) || declaredWasmByUrl.has(bareUrl)) {
      return { url: bareUrl, shortCircuit: true, format: 'module' };
    }

    throw makeLimitError(
      'DISALLOWED_IMPORT',
      'Import "' + specifier + '" is disallowed: only relative isolate modules and allowed node:* built-ins may be imported',
      500,
      { specifier },
    );
  },

  load(url, context, nextLoad) {
    if (declaredWasmByUrl.has(url)) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export default globalThis[Symbol.for("isolate.declaredWasm")](' + JSON.stringify(url) + ');\n',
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
