/**
 * @doc Atomic site manifest and content blobs
 *
 * Published site content is split into a single atomic pointer (`manifest.json`, `ISiteManifest`
 * v1) and immutable, content-addressed JSON payloads (`blobs/<sha256>.json`, computed with pure
 * synchronous SHA-256). A publish writes new blobs first and then swaps `manifest.json`, so public
 * readers always observe a consistent snapshot of routes, prefabs, icon metadata, and site config.
 *
 * Content storage keeps two independent axes: mutable drafts identified by a string `draftId` with
 * optimistic concurrency (`seq`), and immutable published revisions following the
 * `draft -> published -> archived` lifecycle. Public serving reads only `manifest.json` and the
 * exact blob and icon keys listed by `manifestVisibleKeys(manifest)`; drafts and unreferenced
 * blobs are never exposed.
 */
// Native site manifest and content-addressed immutable blob helpers.
// Public serving reads one `manifest.json` (conditional GET) plus immutable `blobs/<sha256>.json`
// and `icons/<tag>.json` payloads. Local `mosetta dev` synthesizes the same `manifest.json` on the
// fly referencing on-disk `versions/<rev>.json` paths so repositories keep human-readable files.
import { routeVariantFields } from './variantSlots';
import { ENTITY_NAME_RE } from './model';
import type { TContentKind } from './model';
import { iconDataPath, versionPath } from './paths';
import { EMPTY_ROOTS, parseRoots } from './roots';
import type { IBlueprintManifest } from './roots';
export { isVariantId, routeVariantFields, projectVariantRoutes } from './variantSlots';
export type { IVariantDocuments } from './variantSlots';

// Pure-ESM synchronous SHA-256 (FIPS 180-4) so `@mosetta/content` bundles cleanly under any
// esbuild platform (including `neutral` without CJS `main` resolution).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(data: Uint8Array): Uint8Array {
  const len = data.length;
  const bitLen = len * 8;
  const paddedLen = (((len + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667; let h1 = 0xbb67ae85; let h2 = 0x3c6ef372; let h3 = 0xa54ff53a;
  let h4 = 0x510e527f; let h5 = 0x9b05688c; let h6 = 0x1f83d9ab; let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0; let b = h1; let c = h2; let d = h3;
    let e = h4; let f = h5; let g = h6; let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false); outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false); outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false); outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false); outView.setUint32(28, h7, false);
  return out;
}

export const MANIFEST_PATH = 'manifest.json';
export const BLOBS_PREFIX = 'blobs/';
export const BLOB_KEY_RE = /^blobs\/([a-f0-9]{64})\.json$/;

const ICON_TAG_RE = /^[A-Za-z0-9_-]{1,128}$/;
const encoder = new TextEncoder();

export interface ISiteManifestRoute {
  readonly pattern: string;
  readonly name: string;
  readonly rev: number;
  readonly blob: string;
  readonly endpoint?: 'handler' | 'action';
  /** True when the route contains a `private: true` tile or manual `private: true` override. */
  readonly private?: boolean;
  /** Unique selector-qualified variant IDs used by the page. Absent for ordinary routes. */
  readonly variants?: readonly string[];
}

export interface ISiteManifestPrefab {
  readonly rev: number;
  readonly blob: string;
  readonly type?: 'page' | 'unit';
  readonly endpoint?: 'handler' | 'action';
}

export interface ISiteManifestIcon {
  readonly tag: string;
  readonly type: string;
}

export interface ISiteManifestConfig {
  readonly languages?: unknown;
  readonly namespace?: string | null;
  readonly ignoredQueryParams?: readonly string[];
}

export interface ISiteManifest {
  readonly version: 1;
  readonly revision: number;
  readonly generation: string;
  readonly config: ISiteManifestConfig;
  readonly icon: ISiteManifestIcon | null;
  readonly routes: readonly ISiteManifestRoute[];
  readonly gone: readonly string[];
  readonly prefabs: Readonly<Record<string, ISiteManifestPrefab>>;
  readonly roots: IBlueprintManifest;
}

export const EMPTY_SITE_MANIFEST: ISiteManifest = {
  version: 1,
  revision: 0,
  generation: '',
  config: {},
  icon: null,
  routes: [],
  gone: [],
  prefabs: {},
  roots: EMPTY_ROOTS,
};

export const blobPath = (digest: string): string => `${BLOBS_PREFIX}${digest}.json`;

export const isBlobPath = (key: string): boolean => BLOB_KEY_RE.test(key);

export function contentBlobDigest(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = sha256(bytes);
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

export function contentBlobOf(value: unknown): {
  readonly json: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly key: string;
} {
  const json = JSON.stringify(value);
  const bytes = encoder.encode(json);
  const digest = contentBlobDigest(bytes);
  return { json, bytes, sha256: digest, key: blobPath(digest) };
}

/** Deterministic route ordering (matches `sortRoutes`). */
export const sortManifestRoutes = (routes: readonly ISiteManifestRoute[]): ISiteManifestRoute[] => (
  [...routes].sort((a, b) => (a.pattern === b.pattern ? a.name.localeCompare(b.name) : a.pattern.localeCompare(b.pattern)))
);

/** Valid blob target in a manifest: either an immutable `blobs/<sha256>.json` or a dev `versions/<rev>.json`. */
export function manifestBlobAllowed(
  ...args: [kind: TContentKind, name: string, rev: number, blob: unknown]
): boolean {
  const [kind, name, rev, blob] = args;
  if (typeof blob !== 'string') return false;
  return isBlobPath(blob) || blob === versionPath(kind, name, rev);
}

function parseManifestConfig(raw: unknown): ISiteManifestConfig {
  const rawConfig = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const ignored = Array.isArray(rawConfig.ignoredQueryParams)
    ? rawConfig.ignoredQueryParams.filter((one): one is string => typeof one === 'string' && one.length > 0)
    : undefined;
  return {
    ...(rawConfig.languages !== undefined ? { languages: rawConfig.languages } : {}),
    ...(typeof rawConfig.namespace === 'string' || rawConfig.namespace === null ? { namespace: rawConfig.namespace } : {}),
    ...(ignored !== undefined ? { ignoredQueryParams: ignored } : {}),
  };
}

function parseManifestIcon(raw: unknown): ISiteManifestIcon | null | 'invalid' {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
  const rawIcon = raw as Record<string, unknown>;
  if (typeof rawIcon.tag !== 'string' || !ICON_TAG_RE.test(rawIcon.tag)
    || typeof rawIcon.type !== 'string' || !rawIcon.type) return 'invalid';
  return { tag: rawIcon.tag, type: rawIcon.type };
}

function isRouteIdentityValid(r: Record<string, unknown>): boolean {
  return typeof r.pattern === 'string' && r.pattern.startsWith('/')
    && typeof r.name === 'string' && ENTITY_NAME_RE.test(r.name)
    && typeof r.rev === 'number' && Number.isSafeInteger(r.rev) && r.rev >= 1;
}

function parseManifestRoute(item: unknown): ISiteManifestRoute | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const r = item as Record<string, unknown>;
  if (!isRouteIdentityValid(r) || !manifestBlobAllowed('pages', r.name as string, r.rev as number, r.blob)) return null;
  const endpoint = r.endpoint === 'handler' || r.endpoint === 'action' ? r.endpoint : undefined;
  return {
    pattern: r.pattern as string,
    name: r.name as string,
    rev: r.rev as number,
    blob: r.blob as string,
    ...(endpoint ? { endpoint } : {}),
    ...(r.private === true ? { private: true } : {}),
    ...routeVariantFields(r),
  };
}

function parseSingleManifestPrefab(name: string, value: unknown): ISiteManifestPrefab | null {
  if (!ENTITY_NAME_RE.test(name) || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  if (typeof p.rev !== 'number' || !Number.isSafeInteger(p.rev) || p.rev < 1) return null;
  if (!manifestBlobAllowed('prefabs', name, p.rev, p.blob)) return null;
  const type = p.type === 'page' || p.type === 'unit' ? p.type : undefined;
  const endpoint = p.endpoint === 'handler' || p.endpoint === 'action' ? p.endpoint : undefined;
  return { rev: p.rev, blob: p.blob as string, ...(type ? { type } : {}), ...(endpoint ? { endpoint } : {}) };
}

function parseManifestPrefabs(raw: unknown): Record<string, ISiteManifestPrefab> {
  const prefabs: Record<string, ISiteManifestPrefab> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return prefabs;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseSingleManifestPrefab(name, value);
    if (parsed) prefabs[name] = parsed;
  }
  return prefabs;
}

/** Strictly parse a site manifest; returns `null` if malformed. */
export function parseSiteManifest(raw: unknown): ISiteManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (data.version !== 1 || typeof data.revision !== 'number' || !Number.isSafeInteger(data.revision) || data.revision < 0) return null;
  if (typeof data.generation !== 'string' || !Array.isArray(data.routes)) return null;
  const icon = parseManifestIcon(data.icon);
  if (icon === 'invalid') return null;

  const routes = data.routes.map(parseManifestRoute).filter((r): r is ISiteManifestRoute => r !== null);
  const gone = Array.isArray(data.gone)
    ? data.gone.filter((pattern): pattern is string => typeof pattern === 'string' && pattern.startsWith('/'))
    : [];

  return {
    version: 1,
    revision: data.revision,
    generation: data.generation,
    config: parseManifestConfig(data.config),
    icon,
    routes: sortManifestRoutes(routes),
    gone: [...new Set(gone)].sort(),
    prefabs: parseManifestPrefabs(data.prefabs),
    roots: data.roots !== undefined ? parseRoots(data.roots) : EMPTY_ROOTS,
  };
}

/** Exact set of object keys a public reader is allowed to fetch under this manifest. */
export function manifestVisibleKeys(manifest: ISiteManifest): Set<string> {
  const keys = new Set<string>([MANIFEST_PATH]);
  if (manifest.icon) keys.add(iconDataPath(manifest.icon.tag));
  for (const route of manifest.routes) keys.add(route.blob);
  for (const prefab of Object.values(manifest.prefabs)) keys.add(prefab.blob);
  return keys;
}
