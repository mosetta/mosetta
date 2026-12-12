import { classifyPackageExports, isTileFacetFile } from '@mosetta/core/internal';
import type { IClassifiedPackageExports } from '@mosetta/core/internal';
import { normalizeVirtualPath } from './mutableMemoryFileSystem';
import type { MutableMemoryFileSystem } from './mutableMemoryFileSystem';
import { path } from './nodeApiBrowser';

const TS_SOURCE_RE = /\.(?:ts|tsx)$/;
const PRIMARY_FACETS = new Set(['component', 'script', 'server', 'editor', 'router']);

interface IAdjacentScanArgs {
  readonly fs: MutableMemoryFileSystem;
  readonly absFile: string;
  readonly stem: string;
  readonly addFile: (target: string) => void;
}

interface IWildcardContext {
  readonly fs: MutableMemoryFileSystem;
  readonly root: string;
  readonly blocked: ReadonlySet<string>;
  readonly explicitTiles: ReadonlySet<string>;
  readonly addFile: (target: string) => void;
}

interface IWildcardPattern {
  readonly keyPrefix: string;
  readonly keySuffix: string;
  readonly target: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTsSource(filePath: string): boolean {
  return TS_SOURCE_RE.test(filePath) && !filePath.endsWith('.d.ts');
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileWildcardRhsRegex(rhs: string): RegExp {
  const parts = rhs.split('*');
  let pattern = `^${escapeRegExp(parts[0])}(.+)`;
  for (let i = 1; i < parts.length; i++) {
    pattern += (i > 1 ? '\\1' : '') + escapeRegExp(parts[i]);
  }
  return new RegExp(`${pattern}$`);
}

function listTilesFallback(fs: MutableMemoryFileSystem, root: string): string[] {
  const tilesDir = normalizeVirtualPath(path.join(root, 'tiles'));
  return fs.listFiles(tilesDir).filter(isTsSource).sort();
}

function walkRootFiles(fs: MutableMemoryFileSystem, root: string, startRel: string): string[] {
  const normRoot = normalizeVirtualPath(root);
  const startAbs = normalizeVirtualPath(path.join(normRoot, startRel || '.'));
  const rootPrefix = normRoot === '/' ? '/' : `${normRoot}/`;
  const out: string[] = [];
  for (const abs of fs.listFiles(startAbs)) {
    if (!abs.startsWith(rootPrefix)) continue;
    const relFromRoot = abs.slice(rootPrefix.length);
    const segments = relFromRoot.split('/');
    if (segments.some((seg) => seg === 'node_modules' || seg.startsWith('.'))) continue;
    out.push(`./${relFromRoot}`);
  }
  return out;
}

function addAdjacentFacets({ fs, absFile, stem, addFile }: IAdjacentScanArgs): void {
  const dir = path.dirname(absFile);
  if (!fs.isDirectory(dir)) return;
  for (const entry of fs.readDir(dir)) {
    if (entry.isDirectory) continue;
    const matched = isTileFacetFile(entry.name);
    if (matched && matched.stem === stem) {
      addFile(path.join(dir, entry.name));
    }
  }
}

function isConditionalTarget(target: unknown): target is Record<string, unknown> {
  return isPlainObject(target) && Object.keys(target).some((k) => k.startsWith('mosetta:'));
}

function wildcardSearchDir(tmpl: string): string {
  const staticPrefix = tmpl.slice(0, tmpl.indexOf('*'));
  return staticPrefix.slice(0, staticPrefix.lastIndexOf('/') + 1);
}

function collectConditionalWildcards(ctx: IWildcardContext, pattern: IWildcardPattern): void {
  const target = pattern.target as Record<string, unknown>;
  const defaultTmpl = typeof target.default === 'string'
    && PRIMARY_FACETS.has(isTileFacetFile(target.default)?.facet ?? '')
    ? target.default
    : null;
  const candidates = [
    target['mosetta:component'],
    target['mosetta:script'],
    target['mosetta:server'],
    target['mosetta:editor'],
    target['mosetta:router'],
    defaultTmpl,
  ].filter((v, idx, arr): v is string => typeof v === 'string' && v.includes('*') && arr.indexOf(v) === idx);

  for (const primaryTmpl of candidates) {
    const re = compileWildcardRhsRegex(primaryTmpl);
    for (const rel of walkRootFiles(ctx.fs, ctx.root, wildcardSearchDir(primaryTmpl))) {
      const m = re.exec(rel);
      if (!m) continue;
      const capture = m[1];
      const tile = `${pattern.keyPrefix}${capture}${pattern.keySuffix}`;
      if (ctx.blocked.has(`./${tile}`) || ctx.explicitTiles.has(tile)) continue;
      for (const [cond, tmpl] of Object.entries(target)) {
        if ((cond.startsWith('mosetta:') || cond === 'default') && typeof tmpl === 'string') {
          ctx.addFile(tmpl.replaceAll('*', capture));
        }
      }
    }
  }
}

function collectStringWildcard(ctx: IWildcardContext, pattern: IWildcardPattern): void {
  const tmpl = typeof pattern.target === 'string'
    ? pattern.target
    : (isPlainObject(pattern.target) && typeof pattern.target.default === 'string' ? pattern.target.default : null);
  if (!tmpl || !tmpl.includes('*')) return;
  const re = compileWildcardRhsRegex(tmpl);
  for (const rel of walkRootFiles(ctx.fs, ctx.root, wildcardSearchDir(tmpl))) {
    const m = re.exec(rel);
    if (!m) continue;
    const matched = isTileFacetFile(rel);
    if (!matched || !PRIMARY_FACETS.has(matched.facet)) continue;
    const tile = `${pattern.keyPrefix}${m[1]}${pattern.keySuffix}`;
    if (ctx.blocked.has(`./${tile}`) || ctx.explicitTiles.has(tile)) continue;
    const abs = normalizeVirtualPath(path.join(ctx.root, rel));
    ctx.addFile(abs);
    addAdjacentFacets({ fs: ctx.fs, absFile: abs, stem: matched.stem, addFile: ctx.addFile });
  }
}

function collectExplicitExports(
  ctx: Pick<IWildcardContext, 'fs' | 'root' | 'addFile'>,
  classified: IClassifiedPackageExports,
): void {
  for (const entry of classified.entries) {
    const facetValues = Object.values(entry.facets).filter((v): v is string => typeof v === 'string');
    for (const target of facetValues) ctx.addFile(target);
    if (facetValues.length === 1) {
      const abs = normalizeVirtualPath(path.join(ctx.root, facetValues[0]));
      const matched = isTileFacetFile(abs);
      if (matched) addAdjacentFacets({ fs: ctx.fs, absFile: abs, stem: matched.stem, addFile: ctx.addFile });
    }
  }
}

function readPackageExports(fs: MutableMemoryFileSystem, normRoot: string): Record<string, unknown> | null {
  const pkgText = fs.readText(normalizeVirtualPath(path.join(normRoot, 'package.json')));
  if (pkgText === undefined) return null;
  try {
    const pkg = JSON.parse(pkgText) as unknown;
    return isPlainObject(pkg) ? pkg : null;
  } catch {
    // fallback: unreadable package.json preserves legacy <root>/tiles/ discovery
    return null;
  }
}

/**
 * Discover all TypeScript/TSX tile source files for a palette in `MutableMemoryFileSystem`
 * using `package.json#exports` (Forms 1-3) and `mosetta.telemetryEvents`, falling back to
 * `<root>/tiles/` when `package.json` or `package.json#exports` is absent.
 */
export function discoverPaletteTsFiles(fs: MutableMemoryFileSystem, root: string): string[] {
  const normRoot = normalizeVirtualPath(root);
  const pkg = readPackageExports(fs, normRoot);
  if (!pkg || !isPlainObject(pkg.exports)) {
    return listTilesFallback(fs, normRoot);
  }

  const found = new Set<string>();
  const addFile = (target: string): void => {
    const abs = normalizeVirtualPath(target.startsWith('/') ? target : path.join(normRoot, target));
    if (isTsSource(abs) && fs.files.has(abs)) found.add(abs);
  };

  const classified = classifyPackageExports(pkg.exports);
  const wcCtx: IWildcardContext = {
    fs,
    root: normRoot,
    blocked: classified.blocked,
    explicitTiles: new Set<string>(classified.entries.map((e) => e.tile)),
    addFile,
  };
  collectExplicitExports(wcCtx, classified);
  for (const wc of classified.wildcards) {
    const starIdx = wc.keyPattern.indexOf('*');
    const pattern: IWildcardPattern = {
      keyPrefix: wc.keyPattern.slice(2, starIdx),
      keySuffix: wc.keyPattern.slice(starIdx + 1),
      target: wc.target,
    };
    if (isConditionalTarget(wc.target)) collectConditionalWildcards(wcCtx, pattern);
    else collectStringWildcard(wcCtx, pattern);
  }

  if (isPlainObject(pkg.mosetta) && typeof pkg.mosetta.telemetryEvents === 'string') {
    addFile(pkg.mosetta.telemetryEvents);
  }

  return [...found].sort();
}
