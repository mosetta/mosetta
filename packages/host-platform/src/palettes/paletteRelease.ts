// A TILE PALETTE RELEASED FROM ITS SOURCES: the pieces the API's host puts together — the files a
// new palette starts with, the version a release takes, the build container's answer read, and the
// push a release is (the very body `mosetta push` sends, so the release rules are the ones every
// publisher runs).
import { compareVersions } from '@mosetta/content/versions';
import {
  DEPS_INDEX_KEY,
  parseDepsIndex,
  parseReleaseManifest,
  parseReleaseManifestKey,
  parseStoreIndex,
  STORE_INDEX_KEY,
} from '@mosetta/core/catalog';
import { parseDepId, parseTileId } from '@mosetta/core/naming';
import { parseTar, writeTar } from '@mosetta/tar';

/** the versions a new palette starts on */
export interface IFrameworkVersions {
  /** the framework set (`@mosetta/react`, `@mosetta/build`, …) */
  readonly framework: string;
  /** the UI kit (`@mosetta/ui-kit-react`); null — the platform has none */
  readonly uiKit: string | null;
  readonly react: string;
}

const coreParts = (v: string): number[] => v.split(/[-+]/)[0].split('.').map((x) => Number.parseInt(x, 10) || 0);

const newer = (a: string, b: string): boolean => compareVersions(a, b) > 0;

const SEMVER_2_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function newestDep(ids: readonly string[], pkg: string): string | null {
  let best: string | null = null;
  for (const id of ids) {
    const parsed = parseDepId(id);
    if (parsed?.pkg === pkg && (!best || newer(parsed.version, best))) best = parsed.version;
  }
  return best;
}

function newestDist(ids: readonly string[], pkg: string): string | null {
  let best: string | null = null;
  for (const id of ids) {
    const parsed = parseTileId(id);
    if (parsed?.pkg === pkg && parsed.facet === 'distribution' && (!best || newer(parsed.version, best))) {
      best = parsed.version;
    }
  }
  return best;
}

/**
 * What a new palette is built on: the newest framework, UI kit and React the platform's tile host
 * descriptor holds — the versions the platform's pages run, so a new palette's tiles share them.
 */
export function frameworkVersionsOf(ids: readonly string[]): IFrameworkVersions | null {
  const framework = newestDep(ids, '@mosetta/react');
  const react = newestDep(ids, 'react');
  if (!framework || !react) return null;
  return { framework, react, uiKit: newestDist(ids, '@mosetta/ui-kit-react') };
}

/** the files a new palette of `brand` starts with */
export function paletteTemplate(brand: string, versions: IFrameworkVersions): Record<string, string> {
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const v = versions.framework;
  return {
    'package.json': json({
      name: brand,
      version: '0.0.1',
      private: true,
      exports: {
        './*': './tiles/*/*.component.tsx',
      },
      dependencies: {
        '@mosetta/core': v,
        '@mosetta/react': v,
        '@mosetta/server-action': v,
        '@mosetta/settings': v,
        ...(versions.uiKit ? { '@mosetta/ui-kit-react': versions.uiKit } : {}),
        react: versions.react,
        // a portal (a drawer, a dialog) is React DOM's: the platform's pages hold it at React's version
        'react-dom': versions.react,
      },
      devDependencies: {
        // the build its tiles are built by, at the framework's version
        '@mosetta/build': v,
        '@types/react': '^19',
        '@types/react-dom': '^19',
        typescript: '^5',
      },
      mosetta: {
        title: brand,
      },
    }),
    'tsconfig.json': json({
      compilerOptions: {
        target: 'ESNext',
        module: 'esnext',
        moduleResolution: 'bundler',
        jsx: 'react-jsx',
        lib: ['dom', 'dom.iterable', 'esnext'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
        resolveJsonModule: true,
        isolatedModules: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        noEmit: true,
      },
      include: ['tiles'],
    }),
  };
}

/**
 * The version a release of `brand` takes: the patch after the newest released (by its palette
 * descriptor's ids), or `current` (its package.json's) when none is released or `current` is newer.
 */
export function nextVersion(brand: string, releasedIds: readonly string[], current: string): string {
  const released = newestDist(releasedIds, brand);
  if (!released || newer(current, released)) return current;
  const [x, y, z] = coreParts(released);
  return `${x}.${y}.${z + 1}`;
}

/** package.json's text with `version` set — its other fields and their order kept */
export function withVersion(packageJson: string, version: string): string {
  const pkg = JSON.parse(packageJson) as Record<string, unknown>;
  return `${JSON.stringify({ ...pkg, version }, null, 2)}\n`;
}

/** the version package.json names, or null */
export function versionOf(packageJson: string | undefined): string | null {
  try {
    const version = (JSON.parse(packageJson ?? '') as { version?: unknown }).version;
    return typeof version === 'string' && SEMVER_2_RE.test(version) ? version : null;
  } catch {
    // fallback: malformed package.json has no parseable version
    return null;
  }
}

export interface IForgeReport {
  readonly ok: boolean;
  readonly stage?: string;
  readonly output?: string;
  readonly ms?: number;
  /** how long each stage took — install, typecheck, build — in ms */
  readonly times?: Readonly<Record<string, number>>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * The body a build from sources is asked with: the palette's files, what the target holds — and
 * whether it is a CHECK, built all the same and answered with no files.
 */
export function forgeRequestOf(files: Readonly<Record<string, string>>, released: readonly string[], { check = false }: { check?: boolean } = {}): ReturnType<typeof writeTar> {
  return writeTar([
    ...Object.entries(files).map(([path, text]) => ({ name: `sources/${path}`, data: encoder.encode(text) })),
    { name: 'released.json', data: encoder.encode(JSON.stringify(released)) },
    { name: 'options.json', data: encoder.encode(JSON.stringify({ mode: 'production', check })) },
  ]);
}

/** the build container's answer: its report, the lock its install wrote (if it moved), the built files */
export function forgeAnswerOf(bytes: Uint8Array): { report: IForgeReport; lock: string | null; files: Map<string, Uint8Array> } {
  let report: IForgeReport = { ok: false, stage: 'build', output: 'the build container gave no report' };
  let lock: string | null = null;
  const files = new Map<string, Uint8Array>();
  for (const entry of parseTar(bytes) as { name: string; data: Uint8Array }[]) {
    if (entry.name === 'report.json') report = JSON.parse(decoder.decode(entry.data)) as IForgeReport;
    else if (entry.name === 'pnpm-lock.yaml') lock = decoder.decode(entry.data);
    else if (entry.name.startsWith('out/')) files.set(entry.name.slice('out/'.length), entry.data);
  }
  return { report, lock, files };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const LOCAL_ROOT_STATIC_RE = /^(?:pages\.json|spa-config\.json|[^/]+\.html)$/;

function ingestManifestEntities(data: Uint8Array, out: Map<string, unknown>): void {
  const parsed = parseReleaseManifest(JSON.parse(decoder.decode(data)));
  for (const entity of parsed?.entities ?? []) {
    const id = (entity as { id?: unknown })?.id;
    if (typeof id === 'string' && !out.has(id)) out.set(id, entity);
  }
}

function ingestCatalogArtifact(key: string, data: Uint8Array, out: Map<string, unknown>): void {
  if (parseReleaseManifestKey(key)) return ingestManifestEntities(data, out);
  if (key === DEPS_INDEX_KEY) {
    const deps = parseDepsIndex(JSON.parse(decoder.decode(data)));
    for (const [id, entity] of Object.entries(deps?.entries ?? {})) {
      if (!out.has(id)) out.set(id, entity);
    }
    return;
  }
  if (key === STORE_INDEX_KEY) {
    const idx = parseStoreIndex(JSON.parse(decoder.decode(data)));
    for (const prefab of Object.values(idx?.prefabs ?? {})) {
      if (prefab?.id && !out.has(prefab.id)) {
        out.set(prefab.id, { id: prefab.id, reference: prefab.reference, assets: [], dependencies: [] });
      }
    }
  }
}

/**
 * What `mosetta push` sends, made of a build's files (`public/…`, `private/…`): the manifest
 * (both descriptors reconstructed from the three-tier catalog, every file with its size and
 * SHA-256, `provenance`) and the files.
 */
export async function pushBodyOf(files: ReadonlyMap<string, Uint8Array>, provenance: Record<string, unknown>): Promise<ReturnType<typeof writeTar>> {
  const sides = { public: [] as { key: string; size: number; sha256: string }[], private: [] as { key: string; size: number; sha256: string }[] };
  const catalogMaps = { public: new Map<string, unknown>(), private: new Map<string, unknown>() };
  const keptFiles: { name: string; data: Uint8Array }[] = [];
  for (const [name, data] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    const side = name.startsWith('public/') ? 'public' : name.startsWith('private/') ? 'private' : null;
    if (!side) continue;
    const key = name.slice(side.length + 1);
    if (side === 'public' && LOCAL_ROOT_STATIC_RE.test(key)) continue;
    sides[side].push({ key, size: data.byteLength, sha256: await sha256Hex(data) });
    keptFiles.push({ name, data });
    ingestCatalogArtifact(key, data, catalogMaps[side]);
  }
  const catalogs = { public: [...catalogMaps.public.values()], private: [...catalogMaps.private.values()] };
  const manifest = { catalogs, files: sides, provenance };
  return writeTar([
    { name: 'release.json', data: encoder.encode(JSON.stringify(manifest)) },
    ...keptFiles,
  ]);
}
