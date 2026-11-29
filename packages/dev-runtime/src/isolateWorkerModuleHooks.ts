// Worker isolate virtual module loader hooks via `module.registerHooks`.

export const WORKER_MODULE_HOOKS_SOURCE = `// 2. Register module.registerHooks({ resolve, load }) to serve virtual in-RAM isolate modules & declared .wasm.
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
      const notFound = createError('Cannot find module "' + specifier + '"');
      notFound.code = 'ERR_MODULE_NOT_FOUND';
      throw notFound;
    }

    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL && context.parentURL.startsWith(ISOLATE_SCHEME)) {
      const candidateUrl = resolveVirtualRelative(specifier, context.parentURL);
      if (virtualSourceByUrl.has(candidateUrl) || declaredWasmByUrl.has(candidateUrl)) {
        return { url: candidateUrl, shortCircuit: true, format: 'module' };
      }
      const notFound = createError('Cannot find isolate module "' + specifier + '"');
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
});`;
