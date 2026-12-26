import { path } from './nodeApi.mjs';
import { BUILTINS, SHIMS } from './specifiers.mjs';
import { formatBytes } from './format.mjs';

/**
 * Build-time preflight checks that catch isolate incompatibilities, missing `authorize`,
 * invalid `package.json#mosetta`, invalid `defaultSettings()`, and catalog entry budget overflows
 * locally during `mosetta build` and `mosetta dev` before `mosetta push`.
 */

export const CATALOG_ENTRY_LIMIT = 2350;
export const CATALOG_ENTRY_WARN_THRESHOLD = 2000;
export const CLIENT_FACET_WARN_BYTES = 250 * 1024;
export const SERVER_FACET_WARN_BYTES = 1024 * 1024;
export const TOTAL_BUNDLE_WARN_BYTES = 2 * 1024 * 1024;

const FORBIDDEN_SERVER_BUILTIN_NAMES = [
  'child_process',
  'cluster',
  'worker_threads',
  'vm',
  'v8',
  'inspector',
  'dgram',
  'net',
  'tls',
  'http2',
  'repl',
  'readline',
];

export const FORBIDDEN_SERVER_BUILTINS = new Set([
  ...FORBIDDEN_SERVER_BUILTIN_NAMES,
  ...FORBIDDEN_SERVER_BUILTIN_NAMES.map((name) => `node:${name}`),
]);

const FORBIDDEN_SERVER_BROWSER_IMPORTS = new Set([
  'react-dom/client',
  'react-dom/hydrate',
]);

const STATIC_IMPORT_RE = /\b(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const DURABLE_OBJECT_RE = /\bextends\s+DurableObject\b|\bimport\s*\{[^}]*\bDurableObject\b[^}]*\}\s*from\s*['"]cloudflare:workers['"]/;
const STRING_MOSETTA_FIELDS = ['title', 'description', 'icon', 'cover'];
const BOOL_MOSETTA_FIELDS = ['internal', 'base'];

export function createPreflightError(code, message) {
  const err = new Error(`preflight [${code}]: ${message}`);
  err.code = code;
  err.fatal = true;
  return err;
}

const TOKEN_FILE_RE = /Common\.tsx?$/;
const COMMON_IMPORT_RE = /\bfrom\s+['"]([^'"]*Common)(?:\.tsx?)?['"]/g;

/** Where the fix of a `declares 'block.settings'` mismatch goes: the file the token comes from. */
function tokenHintOf(fileSystem, file, shown) {
  const dir = path.dirname(file);
  const source = String(fileSystem.readFile(file, 'utf8'));
  const imported = [...source.matchAll(COMMON_IMPORT_RE)]
    .flatMap(([, specifier]) => ['.ts', '.tsx'].map((ext) => path.resolve(dir, specifier + ext)))
    .find((candidate) => fileSystem.exists(candidate));
  if (imported) return `token file: ${shown(imported)} — set blockContext: true on the ServerActionToken it exports`;
  const beside = fileSystem.readDir(dir)
    .filter((entry) => !entry.isDirectory && TOKEN_FILE_RE.test(entry.name))
    .map((entry) => path.join(dir, entry.name))[0];
  return beside
    ? `token file: ${shown(beside)} — set blockContext: true on the ServerActionToken that the action's @DiServerAction receives`
    : `the token is the first argument of the action's @DiServerAction in ${shown(file)}: set blockContext: true on it`;
}

/**
 * The isolate's answer to a `block.settings` mismatch names the action, not the file the fix is in.
 * This appends that file: the token's (`*Common.ts`) when the action declares the capability, the
 * action's own when the token already carries `blockContext: true`.
 */
export function explainCapabilityMismatch(error, { fileSystem, file, root }) {
  if (error?.code !== 'CAPABILITY_MISMATCH') return error;
  const shown = (candidate) => path.relative(root, candidate).split(path.sep).join('/');
  const hint = /declares 'block\.settings'/.test(error.message)
    ? tokenHintOf(fileSystem, file, shown)
    : `action file: ${shown(file)} — declare 'block.settings' in the capabilities of that action's @DiServerAction`;
  const explained = new Error(`${error.message} — ${hint}`);
  explained.code = error.code;
  explained.fatal = true;
  return explained;
}

/**
 * Validates typed fields of `package.json#mosetta` beyond key allowlists.
 */
export function validateMosettaManifest(file, mosetta) {
  for (const field of STRING_MOSETTA_FIELDS) {
    if (mosetta[field] !== undefined && (typeof mosetta[field] !== 'string' || !mosetta[field].trim())) {
      throw createPreflightError('INVALID_MANIFEST', `${file}: "mosetta.${field}" must be a non-empty string`);
    }
  }
  for (const field of BOOL_MOSETTA_FIELDS) {
    if (mosetta[field] !== undefined && typeof mosetta[field] !== 'boolean') {
      throw createPreflightError('INVALID_MANIFEST', `${file}: "mosetta.${field}" must be a boolean`);
    }
  }
  if (mosetta.assetExtensions !== undefined) {
    const ok = Array.isArray(mosetta.assetExtensions)
      && mosetta.assetExtensions.every((ext) => typeof ext === 'string' && ext.startsWith('.') && ext.length > 1);
    if (!ok) {
      throw createPreflightError('INVALID_MANIFEST', `${file}: "mosetta.assetExtensions" must be an array of dot-prefixed extensions (e.g. [".svg"])`);
    }
  }
  if (mosetta.permissions !== undefined) {
    const isList = Array.isArray(mosetta.permissions)
      && mosetta.permissions.every((item) => item && typeof item === 'object' && !Array.isArray(item));
    const isMap = !Array.isArray(mosetta.permissions) && mosetta.permissions !== null && typeof mosetta.permissions === 'object';
    if (!isList && !isMap) {
      throw createPreflightError('INVALID_MANIFEST', `${file}: "mosetta.permissions" must be an array or object of permission definitions`);
    }
  }
  if (mosetta.buildConfigWasm !== undefined) {
    const ok = mosetta.buildConfigWasm !== null
      && typeof mosetta.buildConfigWasm === 'object'
      && !Array.isArray(mosetta.buildConfigWasm)
      && Object.values(mosetta.buildConfigWasm).every((v) => typeof v === 'string' && v.trim().length > 0);
    if (!ok) {
      throw createPreflightError('INVALID_MANIFEST', `${file}: "mosetta.buildConfigWasm" must be an object mapping package names to wasm package specifiers`);
    }
  }
  if (mosetta.service !== undefined && (mosetta.service === null || typeof mosetta.service !== 'object' || Array.isArray(mosetta.service))) {
    throw createPreflightError('INVALID_MANIFEST', `${file}: "mosetta.service" must be a JSON object`);
  }
  if (mosetta.workbench !== undefined && (mosetta.workbench === null || typeof mosetta.workbench !== 'object' || Array.isArray(mosetta.workbench))) {
    throw createPreflightError('INVALID_MANIFEST', `${file}: "mosetta.workbench" must be a JSON object`);
  }
}

export const FORBIDDEN_HOST_PACKAGES = new Set([
  '@mosetta/server',
  '@mosetta/stores',
  '@mosetta/identity',
  '@mosetta/build',
  '@mosetta/router',
  '@mosetta/host-platform',
  '@mosetta/tenancy',
  '@mosetta/auth-service',
  '@mosetta/vps',
  '@mosetta/dev-runtime',
  '@mosetta/workerd',
  '@mosetta/cloudflare',
]);

export const FORBIDDEN_HOST_SUBPATHS = new Set([
  '@mosetta/core/naming',
  '@mosetta/core/catalog',
  '@mosetta/react/ssr',
  '@mosetta/react/mosaic',
  '@mosetta/server-action/client',
  '@mosetta/server-action/mcp',
  '@mosetta/server-action/access',
  '@mosetta/settings/check',
  '@mosetta/settings/portable',
]);

const FORBIDDEN_INTERNAL_SUBPATH_RE = /^@mosetta\/[^/]+\/internal(?:\/|$)/;

function isForbiddenHostPackage(specifier) {
  if (FORBIDDEN_HOST_PACKAGES.has(specifier)) return true;
  for (const pkg of FORBIDDEN_HOST_PACKAGES) {
    if (specifier.startsWith(`${pkg}/`)) return true;
  }
  return false;
}

function isForbiddenHostSubpath(specifier) {
  if (FORBIDDEN_HOST_SUBPATHS.has(specifier)) return true;
  for (const subpath of FORBIDDEN_HOST_SUBPATHS) {
    if (specifier.startsWith(`${subpath}/`)) return true;
  }
  return false;
}

function isForbiddenRuntimeSubpath(specifier) {
  // Bare `@mosetta/runtime` is synthesized by the build's `assets` plugin (`__asset`) when a tile
  // imports static assets (`./logo.png`); all `@mosetta/runtime/*` subpaths are internal host seams.
  return specifier.startsWith('@mosetta/runtime/');
}

function isForbiddenContentImport(specifier) {
  return specifier === '@mosetta/content'
    || (specifier.startsWith('@mosetta/content/') && specifier !== '@mosetta/content/i18n');
}

function isEditorFacet(facet, full) {
  return facet === 'editor' || (facet === 'client' && typeof full === 'string' && full.endsWith('/editor'));
}

/**
 * Rejects direct imports of internal host packages (`@mosetta/server`, `@mosetta/stores`,
 * `@mosetta/identity`, `@mosetta/build`, `@mosetta/runtime/*`, etc.), internal subpaths
 * (`@mosetta/<pkg>/internal*`, `@mosetta/core/{naming,catalog}`, `@mosetta/react/{ssr,mosaic}`,
 * `@mosetta/server-action/{client,mcp,access}`, `@mosetta/settings/{check,portable}`,
 * `@mosetta/content` except `@mosetta/content/i18n`), and `@mosetta/react/editor` outside
 * `*.editor.*` facets in non-internal user tiles/palettes.
 *
 * @param {{ full: string, facet?: string, imports?: string[], internalPalette?: boolean }} options
 */
export function checkForbiddenHostImports({ full, facet = 'client', imports = [], internalPalette = false }) {
  if (internalPalette) return;
  for (const specifier of imports) {
    if (typeof specifier !== 'string') continue;
    if (FORBIDDEN_INTERNAL_SUBPATH_RE.test(specifier)) {
      throw createPreflightError(
        'FORBIDDEN_HOST_IMPORT',
        `${full} (${facet}): imports internal subpath "${specifier}", which is an internal host seam and forbidden in user tiles — use the public Author SDK (@mosetta/react, @mosetta/react/editor, @mosetta/settings, @mosetta/di, @mosetta/server-action/core, @mosetta/server-action/server, @mosetta/core, @mosetta/content/i18n)`,
      );
    }
    if (isForbiddenHostPackage(specifier)) {
      throw createPreflightError(
        'FORBIDDEN_HOST_IMPORT',
        `${full} (${facet}): imports internal host package "${specifier}", which is forbidden in user tiles — use the public Author SDK instead`,
      );
    }
    if (isForbiddenHostSubpath(specifier) || isForbiddenRuntimeSubpath(specifier) || isForbiddenContentImport(specifier)) {
      throw createPreflightError(
        'FORBIDDEN_HOST_IMPORT',
        `${full} (${facet}): imports internal host subpath "${specifier}", which is forbidden in user tiles — use the public Author SDK instead`,
      );
    }
    if ((specifier === '@mosetta/react/editor' || specifier.startsWith('@mosetta/react/editor/')) && !isEditorFacet(facet, full)) {
      throw createPreflightError(
        'FORBIDDEN_HOST_IMPORT',
        `${full} (${facet}): imports "${specifier}" outside an *.editor.* facet — move editor-only UI and hooks into a *.editor.tsx file`,
      );
    }
  }
}

/**
 * Checks direct imports of a client tile facet (`component`, `editor`, `script`) for forbidden
 * Node.js builtins, Cloudflare-only runtime modules, and internal host seams.
 */
/**
 * @param {{ full: string, facet?: string, rawImports?: string[], jsCode?: string, internalPalette?: boolean }} options
 */
export function checkClientFacetImports({ full, facet = 'client', rawImports = [], jsCode = '', internalPalette = false }) {
  checkForbiddenHostImports({ full, facet, imports: rawImports, internalPalette });
  for (const specifier of rawImports) {
    if (typeof specifier !== 'string') continue;
    if (specifier.startsWith('cloudflare:')) {
      throw createPreflightError(
        'FORBIDDEN_IMPORT',
        `${full}: client facet imports "${specifier}", which is Cloudflare-only and forbidden in portable tiles`,
      );
    }
    if (BUILTINS.has(specifier) && !SHIMS[specifier]) {
      throw createPreflightError(
        'FORBIDDEN_IMPORT',
        `${full}: client facet imports Node.js builtin "${specifier}" which is unavailable in browsers — move server logic to a *.server.ts facet`,
      );
    }
  }
  if (jsCode && DURABLE_OBJECT_RE.test(jsCode)) {
    throw createPreflightError(
      'FORBIDDEN_IMPORT',
      `${full}: DurableObject is provider-specific and forbidden in tile code`,
    );
  }
}

/**
 * Extracts static and dynamic string import specifiers remaining external in a bundled ESM file.
 */
export function extractExternalSpecifiers(jsCode) {
  const found = new Set();
  if (typeof jsCode !== 'string' || !jsCode) return [];
  STATIC_IMPORT_RE.lastIndex = 0;
  let match;
  while ((match = STATIC_IMPORT_RE.exec(jsCode)) !== null) {
    const spec = match[1] || match[2];
    if (spec) found.add(spec);
  }
  return [...found];
}

/**
 * Checks a bundled server/SSR/migrations ESM module for forbidden `cloudflare:*`, `DurableObject`,
 * isolate-incompatible Node.js builtins, internal host seams, and browser-only client imports.
 */
export function checkServerFacetBundle({ full, facet, jsCode, directImports = [], internalPalette = false }) {
  checkForbiddenHostImports({ full, facet, imports: directImports, internalPalette });
  const externals = extractExternalSpecifiers(jsCode);
  for (const specifier of externals) {
    if (specifier.startsWith('cloudflare:')) {
      throw createPreflightError(
        'FORBIDDEN_IMPORT',
        `${full} (${facet}): imports "${specifier}" which is Cloudflare-only and forbidden in portable tiles — use platform ports instead`,
      );
    }
    if (FORBIDDEN_SERVER_BUILTINS.has(specifier)) {
      throw createPreflightError(
        'FORBIDDEN_IMPORT',
        `${full} (${facet}): imports "${specifier}" which is not supported in edge/VPS isolates`,
      );
    }
    if (facet === 'server' && FORBIDDEN_SERVER_BROWSER_IMPORTS.has(specifier)) {
      throw createPreflightError(
        'FORBIDDEN_IMPORT',
        `${full} (${facet}): imports browser-only "${specifier}" in a server facet`,
      );
    }
    if (facet === 'migrations' && (BUILTINS.has(specifier) || specifier.startsWith('node:'))) {
      throw createPreflightError(
        'FORBIDDEN_IMPORT',
        `${full} (migrations): settings migrations must be pure and deterministic with no Node.js builtin "${specifier}"`,
      );
    }
  }
  if (DURABLE_OBJECT_RE.test(jsCode)) {
    throw createPreflightError(
      'FORBIDDEN_IMPORT',
      `${full} (${facet}): DurableObject is forbidden in portable tile code`,
    );
  }
}

const EXTENSION_NAME_RE = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/;
const MAX_EXTENSION_NAME_LENGTH = 128;

function isValidExtensionName(value) {
  return typeof value === 'string'
    && value.length <= MAX_EXTENSION_NAME_LENGTH
    && EXTENSION_NAME_RE.test(value);
}

function normalizeVariantSlotSwitch(full, value) {
  if (value === undefined) return undefined;
  const valid = (key) => typeof key === 'string' && key.trim().length > 0;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !valid(value.settingKey)
    || (value.defaultBranchKey !== undefined && !valid(value.defaultBranchKey))) {
    throw createPreflightError(
      'INVALID_VARIANT_SLOT_SWITCH',
      `${full}: invalid variantSlotSwitch declaration — expected { settingKey: string, defaultBranchKey?: string }`,
    );
  }
  const { settingKey, defaultBranchKey } = value;
  return defaultBranchKey === undefined ? { settingKey } : { settingKey, defaultBranchKey };
}

/**
 * Validates and normalizes `definesSlots` and `extendsSlot` extracted from a component side.
 * Throws a fatal preflight error when a tile declares malformed extension metadata.
 */
export function normalizeComponentExtensions(full, raw) {
  let definesSlots;
  if (raw?.definesSlots !== undefined) {
    if (!Array.isArray(raw.definesSlots) || raw.definesSlots.some((item) => !isValidExtensionName(item))) {
      throw createPreflightError(
        'INVALID_EXTENSION_SLOT',
        `${full}: invalid definesSlots declaration — expected an array of namespaced strings like "workbench.home.banners"`,
      );
    }
    const deduped = [...new Set(raw.definesSlots)];
    if (deduped.length) definesSlots = deduped;
  }
  let extendsSlot;
  if (raw?.extendsSlot !== undefined) {
    const slot = raw.extendsSlot;
    if (!slot || typeof slot !== 'object' || Array.isArray(slot) || !isValidExtensionName(slot.target)
      || (slot.order !== undefined && (typeof slot.order !== 'number' || !Number.isFinite(slot.order)))) {
      throw createPreflightError(
        'INVALID_EXTENSION_SLOT',
        `${full}: invalid extendsSlot declaration — expected { target: "<namespace>.<slot>", order?: number }`,
      );
    }
    extendsSlot = slot.order !== undefined ? { target: slot.target, order: slot.order } : { target: slot.target };
  }
  return { definesSlots, extendsSlot, variantSlotSwitch: normalizeVariantSlotSwitch(full, raw?.variantSlotSwitch) };
}

const PRIVATE_ACTION_CACHE_CAPABILITIES = new Set([
  'content.read',
  'content.write',
  'media.read',
  'media.write',
  'previews.share',
  'code.read',
  'code.manage',
  'repositories.read',
  'database.write',
  'actions.invoke',
  'admin.api',
  'host.outbound',
]);

function isPositiveFiniteTtl(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Validates declarative `cache` metadata in described server actions during `mosetta build`.
 * Rejects malformed cache declarations (`INVALID_ACTION_CACHE`) and strictly forbids combining
 * `cache.server` with permissions, private capabilities, or non-read-only actions (`UNSAFE_SERVER_ACTION_CACHE`).
 */
export function checkServerActionCaching({ full, offers }) {
  const actions = offers?.actions;
  if (!Array.isArray(actions)) return;
  for (const action of actions) {
    const cache = action?.cache;
    if (cache === undefined) continue;
    if (!cache || typeof cache !== 'object' || Array.isArray(cache)) {
      throw createPreflightError('INVALID_ACTION_CACHE', `${full} (${action?.name ?? 'action'}): cache must be an object with client and/or server`);
    }
    if (cache.client !== undefined) {
      const validTtl = isPositiveFiniteTtl(cache.client?.ttlSec);
      const validSwr = cache.client?.swrSec === undefined
        || (typeof cache.client.swrSec === 'number' && Number.isFinite(cache.client.swrSec) && cache.client.swrSec >= 0);
      if (!validTtl || !validSwr) {
        throw createPreflightError('INVALID_ACTION_CACHE', `${full} (${action.name}): invalid cache.client declaration`);
      }
    }
    if (cache.server !== undefined) {
      if (!isPositiveFiniteTtl(cache.server?.ttlSec)) {
        throw createPreflightError('INVALID_ACTION_CACHE', `${full} (${action.name}): cache.server.ttlSec must be a positive finite number`);
      }
      if (action.permission) {
        throw createPreflightError('UNSAFE_SERVER_ACTION_CACHE', `${full} (${action.name}): cache.server cannot be combined with permission "${action.permission.name}"`);
      }
      const caps = [...(action.capabilities ?? []), ...(action.optionalCapabilities ?? [])];
      const forbiddenCap = caps.find((cap) => PRIVATE_ACTION_CACHE_CAPABILITIES.has(cap));
      if (forbiddenCap) {
        throw createPreflightError('UNSAFE_SERVER_ACTION_CACHE', `${full} (${action.name}): cache.server cannot be combined with private capability "${forbiddenCap}"`);
      }
      if (action.readOnly === false || action.mcp?.readOnly === false) {
        throw createPreflightError('UNSAFE_SERVER_ACTION_CACHE', `${full} (${action.name}): cache.server cannot be used on a non-read-only action`);
      }
    }
  }
}

/**
 * Validates and normalizes `private` extracted from a component or root component side.
 * Throws a fatal preflight error when a tile declares a non-boolean `private` value.
 */
export function normalizeComponentPrivate(full, raw) {
  const value = raw?.isPrivate;
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value ? true : undefined;
  throw createPreflightError(
    'INVALID_PRIVATE_FLAG',
    `${full}: invalid private declaration — expected a boolean (true or false)`,
  );
}

const PREVIEW_SIZE_PRESETS = new Set(['compact', 'card', 'wide']);

/**
 * Validates and normalizes `previewSize` extracted from an editor side (`defineEditorSide`).
 * Throws a fatal preflight error when a tile declares an invalid preview size.
 */
export function normalizeEditorPreviewSize(full, raw) {
  const value = raw?.previewSize;
  if (value === undefined) return undefined;
  if (typeof value === 'string' && PREVIEW_SIZE_PRESETS.has(value)) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const validWidth = typeof value.width === 'number' && Number.isFinite(value.width) && value.width > 0;
    const validHeight = value.height === undefined
      || (typeof value.height === 'number' && Number.isFinite(value.height) && value.height > 0);
    if (validWidth && validHeight) {
      return value.height !== undefined ? { width: value.width, height: value.height } : { width: value.width };
    }
  }
  throw createPreflightError(
    'INVALID_PREVIEW_SIZE',
    `${full}: invalid previewSize declaration — expected "compact" | "card" | "wide" or { width: number, height?: number }`,
  );
}

/**
 * Safely extracts `previewSize` from a built passive CJS editor facet by stubbing external
 * dependencies with recursive Proxies and capturing `defineEditorSide(spec)`.
 */
export async function extractEditorPreviewSize({ jsCode, full, evaluate }) {
  const harness = `
const STUB_MARK = Symbol.for('mosetta.preflight.stub');
function makeStub(tag) {
  const fn = function Stub() { return null; };
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === STUB_MARK) return true;
      if (prop === '__esModule') return true;
      if (prop === Symbol.toPrimitive) return () => tag;
      if (prop === 'then') return undefined;
      if (prop === 'default') return fn;
      return makeStub(tag + '.' + String(prop));
    },
    apply() { return makeStub(tag + '()'); },
    construct() { return makeStub('new ' + tag); },
  });
}
function containsStub(val, seen = new Set()) {
  if (val === null || (typeof val !== 'object' && typeof val !== 'function')) return false;
  if (val[STUB_MARK] === true) return true;
  if (seen.has(val)) return false;
  seen.add(val);
  if (Array.isArray(val)) return val.some((item) => containsStub(item, seen));
  for (const v of Object.values(val)) {
    if (containsStub(v, seen)) return true;
  }
  return false;
}
let captured = null;
const editorStub = new Proxy({}, {
  get(_t, prop) {
    if (prop === '__esModule') return true;
    if (prop === 'defineEditorSide') return (spec) => { captured = spec; return spec; };
    return makeStub('editor.' + String(prop));
  },
});
const hadMosetta = Object.prototype.hasOwnProperty.call(globalThis, '__mosetta__');
const prevMosetta = globalThis.__mosetta__;
const prevGlobalKeys = new Set(Reflect.ownKeys(globalThis));
let loadError = null;
let previewSize = undefined;
try {
  globalThis.__mosetta__ = {};
  ${jsCode}
  const entry = globalThis.__mosetta__[${JSON.stringify(full)}];
  const factory = Array.isArray(entry) ? entry[0] : null;
  const mod = { exports: {} };
  const meta = { url: 'https://preflight.local/tile.editor.js', import: async () => makeStub('lazy') };
  if (typeof factory === 'function') {
    try {
      factory((id) => {
        const s = String(id);
        return (s.includes('@mosetta/react/editor@') || s === '@mosetta/react/editor'
          || s.includes('@mosetta/react@') || s === '@mosetta/react')
          ? editorStub
          : makeStub(s);
      }, mod.exports, mod, meta);
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    }
    const spec = captured ?? mod.exports?.default ?? null;
    if (spec && typeof spec === 'object' && spec.previewSize !== undefined && !containsStub(spec.previewSize)) {
      previewSize = spec.previewSize;
    }
  }
} finally {
  if (hadMosetta) globalThis.__mosetta__ = prevMosetta;
  else delete globalThis.__mosetta__;
  for (const key of Reflect.ownKeys(globalThis)) {
    if (!prevGlobalKeys.has(key)) {
      try {
        delete globalThis[key];
      } catch {
        // non-configurable global property; ignore
      }
    }
  }
}
export const result = { previewSize, loadError };
`;
  const evaluated = await evaluate(harness);
  return evaluated?.result ?? { previewSize: undefined, loadError: null };
}

/**
 * Safely extracts `defaultSettings()` and extension slot metadata from a built passive CJS
 * component factory by stubbing external dependencies with recursive Proxies and capturing
 * `defineComponentSide(spec)` / `defineRootComponentSide(spec)`.
 */
export async function extractComponentDefaultSettings({ jsCode, full, evaluate }) {
  const harness = `
const STUB_MARK = Symbol.for('mosetta.preflight.stub');
function makeStub(tag) {
  const fn = function Stub() { return null; };
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === STUB_MARK) return true;
      if (prop === '__esModule') return true;
      if (prop === Symbol.toPrimitive) return () => tag;
      if (prop === 'then') return undefined;
      if (prop === 'default') return fn;
      return makeStub(tag + '.' + String(prop));
    },
    apply() { return makeStub(tag + '()'); },
    construct() { return makeStub('new ' + tag); },
  });
}
function containsStub(val, seen = new Set()) {
  if (val === null || (typeof val !== 'object' && typeof val !== 'function')) return false;
  if (val[STUB_MARK] === true) return true;
  if (seen.has(val)) return false;
  seen.add(val);
  if (Array.isArray(val)) return val.some((item) => containsStub(item, seen));
  for (const v of Object.values(val)) {
    if (containsStub(v, seen)) return true;
  }
  return false;
}
let captured = null;
let isRoot = false;
const reactStub = new Proxy({}, {
  get(_t, prop) {
    if (prop === '__esModule') return true;
    if (prop === 'defineComponentSide') return (spec) => { captured = spec; return spec; };
    if (prop === 'defineRootComponentSide') return (spec) => { isRoot = true; captured = spec; return spec; };
    if (prop === 'markInternalTile') return (x) => x;
    return makeStub('react.' + String(prop));
  },
});
const hadMosetta = Object.prototype.hasOwnProperty.call(globalThis, '__mosetta__');
const prevMosetta = globalThis.__mosetta__;
const prevGlobalKeys = new Set(Reflect.ownKeys(globalThis));
let loadError = null;
let callError = null;
let hasDefaultSettings = false;
let usedExternalStub = false;
let value = undefined;
let definesSlots = undefined;
let extendsSlot = undefined;
let variantSlotSwitch = undefined;
let isPrivate = undefined;
try {
  globalThis.__mosetta__ = {};
  ${jsCode}
  const entry = globalThis.__mosetta__[${JSON.stringify(full)}];
  const factory = Array.isArray(entry) ? entry[0] : null;
  const mod = { exports: {} };
  const meta = { url: 'https://preflight.local/tile.js', import: async () => makeStub('lazy') };
  if (typeof factory === 'function') {
    try {
      factory((id) => {
        const s = String(id);
        return (s.includes('@mosetta/react@') || s === '@mosetta/react' || s.includes('@mosetta/react/internal@') || s === '@mosetta/react/internal')
          ? reactStub
          : makeStub(s);
      }, mod.exports, mod, meta);
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    }
    const spec = captured ?? mod.exports?.default ?? null;
    if (spec && typeof spec === 'object') {
      if (spec.definesSlots !== undefined && !containsStub(spec.definesSlots)) {
        definesSlots = spec.definesSlots;
      }
      if (spec.extendsSlot !== undefined && !containsStub(spec.extendsSlot)) {
        extendsSlot = spec.extendsSlot;
      }
      if (spec.variantSlotSwitch !== undefined && !containsStub(spec.variantSlotSwitch)) {
        variantSlotSwitch = spec.variantSlotSwitch;
      }
      if (spec.private !== undefined && !containsStub(spec.private)) {
        isPrivate = spec.private;
      }
      if (typeof spec.defaultSettings === 'function') {
        hasDefaultSettings = true;
        try {
          const raw = spec.defaultSettings();
          if (containsStub(raw)) {
            usedExternalStub = true;
          } else {
            value = raw;
          }
        } catch (err) {
          callError = err instanceof Error ? err.message : String(err);
        }
      }
    }
  }
} finally {
  if (hadMosetta) globalThis.__mosetta__ = prevMosetta;
  else delete globalThis.__mosetta__;
  for (const key of Reflect.ownKeys(globalThis)) {
    if (!prevGlobalKeys.has(key)) {
      try {
        delete globalThis[key];
      } catch {
        // non-configurable global property; ignore
      }
    }
  }
}
export const result = { isRoot, hasDefaultSettings, usedExternalStub, value, loadError, callError, definesSlots, extendsSlot, variantSlotSwitch, isPrivate };
`;
  const evaluated = await evaluate(harness);
  return evaluated?.result ?? { isRoot: false, hasDefaultSettings: false, usedExternalStub: false, value: undefined, loadError: null, callError: null, definesSlots: undefined, extendsSlot: undefined, variantSlotSwitch: undefined, isPrivate: undefined };
}

/**
 * Enforces the isolate catalog entry limit (`> 2350` hard fail, `> 2000` warning).
 */
export function checkCatalogBudget({ publicCount, privateCount, releasedCount = 0 }) {
  const total = publicCount + privateCount + releasedCount;
  const warnings = [];
  if (total > CATALOG_ENTRY_LIMIT) {
    throw createPreflightError(
      'CATALOG_ENTRY_LIMIT',
      `catalog contains ${total} entries (public: ${publicCount}, private: ${privateCount}, released: ${releasedCount}), exceeding the safe isolate limit of ${CATALOG_ENTRY_LIMIT} — split large palettes or trim unused dependencies`,
    );
  }
  if (total > CATALOG_ENTRY_WARN_THRESHOLD) {
    warnings.push({
      code: 'CATALOG_ENTRY_BUDGET',
      message: `catalog has ${total}/${CATALOG_ENTRY_LIMIT} entries — approaching isolate memory limit`,
    });
  }
  return { total, warnings };
}

/**
 * Checks bundle byte sizes against soft budgets and returns non-fatal warnings.
 */
export function checkBundleSizeBudgets({ report }) {
  const warnings = [];
  let totalBytes = 0;
  for (const dist of report?.distributions ?? []) {
    for (const mod of dist.modules ?? []) {
      for (const f of mod.facets ?? []) {
        totalBytes += f.bytes || 0;
        const label = `${dist.namespace}@${dist.version}/${mod.name}/${f.facet}`;
        if ((f.facet === 'component' || f.facet === 'editor' || f.facet === 'script') && f.bytes > CLIENT_FACET_WARN_BYTES) {
          warnings.push({
            code: 'BUNDLE_SIZE_CLIENT',
            message: `${label} is ${formatBytes(f.bytes)} (soft budget: ${formatBytes(CLIENT_FACET_WARN_BYTES)})`,
          });
        }
        if ((f.facet === 'server' || f.facet === 'ssr') && f.bytes > SERVER_FACET_WARN_BYTES) {
          warnings.push({
            code: 'BUNDLE_SIZE_SERVER',
            message: `${label} is ${formatBytes(f.bytes)} (soft budget: ${formatBytes(SERVER_FACET_WARN_BYTES)})`,
          });
        }
      }
    }
  }
  for (const dep of report?.dependencies ?? []) {
    totalBytes += dep.bytes || 0;
  }
  if (totalBytes > TOTAL_BUNDLE_WARN_BYTES) {
    warnings.push({
      code: 'BUNDLE_SIZE_TOTAL',
      message: `total built bundle size is ${formatBytes(totalBytes)} (soft budget: ${formatBytes(TOTAL_BUNDLE_WARN_BYTES)})`,
    });
  }
  return { totalBytes, warnings };
}
