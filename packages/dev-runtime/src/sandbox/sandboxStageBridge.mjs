// Browser script injected into the SSR stage iframe to handle live theme switches and instant settings patches.
export function buildSandboxStageBridgeScript() {
  return `(function () {
  var origin = location.origin;
  var mountHandle = null;
  var baseEnvelope = null;

  function readEnvelope() {
    if (baseEnvelope) return baseEnvelope;
    var el = document.getElementById('pageContent');
    if (!el) return null;
    try {
      baseEnvelope = JSON.parse(el.textContent || '{}');
    } catch (_e) {
      baseEnvelope = null;
    }
    return baseEnvelope;
  }

  function applyTheme(theme) {
    var safe = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', safe);
    document.documentElement.style.colorScheme = safe;
  }

  function patchNode(nodes, targetId, settings, children) {
    if (!Array.isArray(nodes)) return nodes;
    return nodes.map(function (node) {
      if (!node || typeof node !== 'object') return node;
      if (node.id === targetId) {
        var next = Object.assign({}, node, { settings: settings });
        if (Array.isArray(children)) next.children = children;
        return next;
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        return Object.assign({}, node, { children: patchNode(node.children, targetId, settings, children) });
      }
      return node;
    });
  }

  function applySettingsPatch(msg) {
    var env = readEnvelope();
    if (!env || !env.reference) return;
    var holder = globalThis.__mosettaModules__;
    var rootEntry = holder && typeof holder.getModule === 'function' ? holder.getModule(env.reference) : null;
    var rootMod = rootEntry && rootEntry.module;
    if (!rootMod || typeof rootMod.mount !== 'function') return;

    var targetId = msg.nodeId || 'sandbox-tile';
    var nextChildren = patchNode(env.children, targetId, msg.settings || {}, msg.children);
    var nextTree = Object.assign({}, env, { ssrRendered: false, children: nextChildren });

    if (!mountHandle) {
      var prev = document.getElementById('root');
      var container = document.createElement('div');
      container.id = 'sandbox-live-root';
      if (prev && prev.parentNode) {
        prev.parentNode.replaceChild(container, prev);
      } else {
        document.body.appendChild(container);
      }
      mountHandle = rootMod.mount(container, { tree: nextTree });
    } else {
      mountHandle.render(nextTree);
    }
  }

  window.addEventListener('message', function (event) {
    if (event.origin !== origin) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'sandbox:theme') {
      applyTheme(msg.theme);
    } else if (msg.type === 'sandbox:patch-settings') {
      applySettingsPatch(msg);
    }
  });

  window.addEventListener('error', function (event) {
    try {
      window.parent.postMessage({ type: 'sandbox:stage-error', message: String(event.message || 'Stage error') }, origin);
    } catch (_e) { /* ignore postMessage errors */ }
  });

  if (window.parent && window.parent !== window) {
    window.addEventListener('load', function () {
      var env = readEnvelope();
      try {
        window.parent.postMessage({
          type: 'sandbox:stage-ready',
          ssrRendered: Boolean(env && env.ssrRendered),
        }, origin);
      } catch (_e) { /* ignore postMessage errors */ }
    });
  }
})();`;
}
