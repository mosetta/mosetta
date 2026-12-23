// Minimal passive-factory loader snippet for loading tile components, editor facets, and DI inside the sandbox shell.
export const SANDBOX_CLIENT_LOADER_SCRIPT = `
function createSandboxLoader(catalog) {
  var registry = (globalThis.__mosetta__ = globalThis.__mosetta__ || {});
  var byId = new Map();
  var bySpec = new Map();
  var urlFactories = new Map();
  var instances = new Map();
  var inFlight = new Map();
  var loadedCss = new Set();
  var loadedTiles = new Map();

  (catalog.entities || []).forEach(function (ent) {
    byId.set(ent.id, ent);
    if (ent.aliases) {
      ent.aliases.forEach(function (alias) {
        if (!byId.has(alias)) byId.set(alias, ent);
      });
    }
    if (ent.specKey && !bySpec.has(ent.specKey)) {
      bySpec.set(ent.specKey, ent.id);
    }
  });

  function versionToken(integrity) {
    if (typeof integrity !== 'string' || !integrity) return '';
    return integrity.replace(/^sha\\d+-/, '').replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '').slice(0, 16);
  }

  function withVersion(url, integrity) {
    var tok = versionToken(integrity);
    if (!tok) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'v=' + tok;
  }

  function resolveEntity(id) {
    if (byId.has(id)) return byId.get(id);
    if (typeof id === 'string' && !id.startsWith('deps/') && id.indexOf('/') > 0) {
      var asComp = id + '/component';
      if (byId.has(asComp)) return byId.get(asComp);
    }
    if (typeof id === 'string' && id.startsWith('deps/')) {
      var withoutPrefix = id.slice(5);
      var at = withoutPrefix.lastIndexOf('@');
      var spec = at > 0 ? withoutPrefix.slice(0, at) : withoutPrefix;
      var mapped = bySpec.get(spec);
      if (mapped && byId.has(mapped)) return byId.get(mapped);
    }
    return null;
  }

  function targetFor(id) {
    var ent = resolveEntity(id);
    var resolvedId = ent ? ent.id : id;
    var jsPath = ent ? ent.jsPath : ('/' + resolvedId + '.js');
    var integrity = ent ? ent.integrity : undefined;
    var rawUrl = new URL(jsPath, location.origin).href;
    return {
      id: resolvedId,
      ent: ent,
      url: withVersion(rawUrl, integrity),
      integrity: integrity,
      isCss: Boolean(ent && ent.isCss),
    };
  }

  function loadScript(url, integrity) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = url;
      s.async = true;
      s.crossOrigin = 'anonymous';
      if (integrity) s.integrity = integrity;
      s.addEventListener('load', function () { resolve(); }, { once: true });
      s.addEventListener('error', function () {
        s.remove();
        reject(new Error('Failed to load module: ' + url));
      }, { once: true });
      document.head.appendChild(s);
    });
  }

  function ensureLoaded(target) {
    if (urlFactories.has(target.url)) return Promise.resolve(urlFactories.get(target.url));
    if (target.id && Array.isArray(registry[target.id])) {
      urlFactories.set(target.url, registry[target.id]);
      return Promise.resolve(registry[target.id]);
    }
    var pending = inFlight.get(target.url);
    if (!pending) {
      pending = loadScript(target.url, target.integrity).then(function () {
        var entry = target.id ? registry[target.id] : null;
        if (!Array.isArray(entry) || typeof entry[0] !== 'function') {
          throw new Error('Factory missing for ' + target.id);
        }
        urlFactories.set(target.url, entry);
        return entry;
      }).catch(function (err) {
        inFlight.delete(target.url);
        throw err;
      });
      inFlight.set(target.url, pending);
    }
    return pending;
  }

  function ensureGraph(target, visited) {
    if (target.isCss) return Promise.resolve();
    return ensureLoaded(target).then(function (entry) {
      var deps = Array.isArray(entry[1]) ? entry[1] : [];
      return Promise.all(deps.map(function (depId) {
        var next = targetFor(depId);
        if (next.isCss || visited.has(next.url)) return Promise.resolve();
        visited.add(next.url);
        return ensureGraph(next, visited);
      }));
    });
  }

  function toEsm(exp) {
    if (exp && typeof exp === 'object' && exp.__esModule) return exp;
    if (exp && (typeof exp === 'object' || typeof exp === 'function')) {
      var ns = Object.create(null);
      Object.defineProperty(ns, 'default', { enumerable: true, value: exp });
      Object.keys(exp).forEach(function (k) {
        if (k !== 'default') Object.defineProperty(ns, k, { enumerable: true, get: function () { return exp[k]; } });
      });
      return ns;
    }
    return { default: exp };
  }

  function instantiate(target) {
    var cached = instances.get(target.url);
    if (cached) return cached.exports;
    var entry = urlFactories.get(target.url) || (target.id ? registry[target.id] : null);
    if (!entry) throw new Error('Module not loaded: ' + target.id);
    var mod = { exports: {} };
    instances.set(target.url, mod);
    var localRequire = function (depId) {
      var next = targetFor(depId);
      if (next.isCss) return {};
      return instantiate(next);
    };
    var meta = { url: target.url, import: function (spec) { return importModule(spec); } };
    try {
      entry[0](localRequire, mod.exports, mod, meta);
    } catch (err) {
      instances.delete(target.url);
      throw err;
    }
    return mod.exports;
  }

  function importModule(id) {
    var target = targetFor(id);
    if (instances.has(target.url)) return Promise.resolve(toEsm(instances.get(target.url).exports));
    var visited = new Set([target.url]);
    return ensureGraph(target, visited).then(function () {
      return toEsm(instantiate(target));
    });
  }

  function ensureCss(id) {
    var seen = new Set();
    var queue = [id];
    var links = [];
    while (queue.length > 0) {
      var ent = resolveEntity(queue.shift());
      if (!ent || seen.has(ent.id)) continue;
      seen.add(ent.id);
      (ent.cssPaths || []).forEach(function (cssPath) {
        var href = withVersion(new URL(cssPath, location.origin).href, ent.integrity);
        if (!loadedCss.has(href)) {
          loadedCss.add(href);
          links.push(href);
        }
      });
      (ent.dependencies || []).forEach(function (d) { queue.push(d); });
    }
    return Promise.all(links.map(function (href) {
      return new Promise(function (resolve) {
        var link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        link.crossOrigin = 'anonymous';
        link.addEventListener('load', resolve, { once: true });
        link.addEventListener('error', resolve, { once: true });
        document.head.appendChild(link);
      });
    }));
  }

  function installHolder() {
    globalThis.__mosettaModules__ = {
      getModule: function (ref) {
        var ent = resolveEntity(ref);
        return loadedTiles.get(ref) || (ent ? loadedTiles.get(ent.id) : undefined);
      },
      loadModule: function (ref) {
        var ent = resolveEntity(ref);
        var key = ent ? ent.id : ref;
        var cached = loadedTiles.get(ref) || loadedTiles.get(key);
        if (cached) return Promise.resolve(cached);
        return importModule(key).then(
          function (ns) {
            var item = { reference: ref, module: ns.default !== undefined ? ns.default : ns };
            loadedTiles.set(ref, item);
            loadedTiles.set(key, item);
            return item;
          },
          function (error) {
            return { reference: ref, error: error };
          }
        );
      },
      prepare: function () { return Promise.resolve(); },
    };
  }

  installHolder();

  return {
    importModule: importModule,
    ensureCss: ensureCss,
    resolvePkg: function (spec) {
      var id = bySpec.get(spec);
      return id ? importModule(id) : Promise.resolve(null);
    },
    preloadModule: function (ref) {
      return globalThis.__mosettaModules__.loadModule(ref);
    },
  };
}
`;
