import { path } from './nodeApi.mjs';
import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { hashedAssetName } from './hash.mjs';

// Scope every rule's selectors under `.<scopeClass>` (skip @keyframes steps).
function scopePlugin(scopeClass) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(scopeClass)) {
    throw new Error(`invalid CSS scopeClass: ${scopeClass}`);
  }
  const plugin = () => ({
    postcssPlugin: 'mosetta-scope',
    // Once + walkRules visits each existing rule exactly once (the Rule visitor re-runs on mutation).
    Once(root) {
      root.walkRules((rule) => {
        const parent = rule.parent;
        if (parent && parent.type === 'atrule' && /keyframes$/i.test(parent.name)) return;
        rule.selectors = rule.selectors.map((s) => `.${scopeClass} ${s}`);
      });
    },
  });
  plugin.postcss = true;
  return plugin();
}

// Neutralize global root selectors (html/body/:root/:host) in UNscoped shared css: under the
// per-module scope these rules were dead (`.<full> body` never matches) — we keep the same
// semantics deterministically and byte-identically: a dead-class prefix. Disciplined css
// (.dui-root) never touches this path.
function neutralizeGlobals() {
  const GLOBAL_ROOT = /^(html|body|:root|:host)(?![\w-])/;
  const plugin = () => ({
    postcssPlugin: 'mosetta-neutralize-globals',
    Once(root) {
      root.walkRules((rule) => {
        const parent = rule.parent;
        if (parent && parent.type === 'atrule' && /keyframes$/i.test(parent.name)) return;
        rule.selectors = rule.selectors.map((s) => (GLOBAL_ROOT.test(s.trim()) ? `.mosetta-neutralized-global ${s}` : s));
      });
    },
  });
  plugin.postcss = true;
  return plugin();
}

// Rewrite relative url(...) refs → ./<hashed>, collecting assets to co-locate next to the stylesheet.
function urlRewrite(fileSystem, cssDir, assets) {
  const plugin = () => ({
    postcssPlugin: 'mosetta-url-rewrite',
    Declaration(decl) {
      if (!decl.value || !decl.value.includes('url(')) return;
      const parsed = valueParser(decl.value);
      parsed.walk((node) => {
        if (node.type !== 'function' || node.value !== 'url' || !node.nodes[0]) return;
        const urlNode = node.nodes[0];
        const raw = urlNode.value;
        if (!raw || /^(https?:|data:|#|\/)/.test(raw)) return; // skip absolute / data / anchor
        const abs = path.resolve(cssDir, raw);
        if (!fileSystem.exists(abs)) return;
        const buf = fileSystem.readFile(abs);
        const out = hashedAssetName(abs, buf);
        assets.set(out, abs);
        urlNode.value = './' + out;
      });
      decl.value = parsed.toString();
    },
  });
  plugin.postcss = true;
  return plugin();
}

/**
 * Css minification — a prod post-pass by the SAME engine that minifies js (`minifyChunk`).
 *
 * A dedicated css tool (lightningcss and the like) is deliberately not bundled: the only thing
 * we were missing is compression, and the engine already has it; a full css compiler is +16 MB
 * of wasm in EVERY isolate's bundle (the whole build bundle is 18.9 MB today) for percentage
 * points of compression and browserslist lowering — i.e. for one distributive's configuration.
 * Whoever needs that plugs their own into `mosetta.build.mjs` (the hook path was verified with
 * lightningcss-wasm exactly).
 *
 * `target` is NOT set: we want compression, not syntax rewriting — lowering for old browsers is
 * the tenant's choice, and the build must not silently change css semantics on their behalf.
 */
async function minifyCss(engine, css) {
  const r = await engine.transform(css, { loader: 'css', minify: true });
  return r.code;
}

/**
 * Process a module's CSS files: scope selectors with `.<scopeClass>` (dev+prod) and rewrite
 * relative url() to co-located hashed assets. Returns { css, assets: Map(out -> srcAbs) }.
 * scopeClass === null → no scoping (dependency css isolates itself).
 *
 * Minification — production only and AFTER scoping/`url()` rewriting: compression gets exactly
 * the css that would ship in the distributive, with scope prefixes and `./<hashed>` links in place.
 */
export async function processCss({ fileSystem, cssFiles, scopeClass, engine, mode = 'development' }) {
  const assets = new Map();
  let combined = '';
  for (const file of cssFiles) {
    const raw = fileSystem.readFile(file, 'utf8');
    // map: false prevents PostCSS from probing the real disk or parsing
    // an inline map before plugins run. CSS artifacts have no map consumer.
    const result = await postcss([
      ...(scopeClass ? [scopePlugin(scopeClass)] : [neutralizeGlobals()]),
      // Drop standalone directives, including legacy @ comments. A matching
      // string inside content or a data URL is still part of the stylesheet.
      {
        postcssPlugin: 'mosetta-css-map',
        Comment(comment) {
          if (/^[#@]\s*sourceMappingURL\s*=/.test(comment.text)) comment.remove();
        },
      },
      urlRewrite(fileSystem, path.dirname(file), assets),
    ]).process(raw, { from: file, map: false });
    combined += result.css + '\n';
  }
  const css = mode === 'production' ? await minifyCss(engine, combined) : combined;
  return { css, assets };
}
