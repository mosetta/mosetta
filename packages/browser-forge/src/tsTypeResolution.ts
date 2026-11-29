import { path } from './nodeApiBrowser';
import { normalizeVirtualPath } from './mutableMemoryFileSystem';
import type { MutableMemoryFileSystem } from './mutableMemoryFileSystem';

export interface IResolveTypesRequest {
  readonly fs: MutableMemoryFileSystem;
  readonly pkgDir: string;
  readonly subPath: string;
  readonly runtimeResolved: string;
}

function readPackageJson(fs: MutableMemoryFileSystem, pkgDir: string): Record<string, unknown> | null {
  const text = fs.readText(path.join(pkgDir, 'package.json'));
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    // fallback: malformed package.json cannot provide type entry points
    return null;
  }
}

export function findEnclosingPackageDir(fs: MutableMemoryFileSystem, filePath: string): string | null {
  let dir = path.dirname(normalizeVirtualPath(filePath));
  for (let i = 0; i < 20; i++) {
    if (fs.files.has(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveTypesExportField(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const obj = entry as Record<string, unknown>;
  for (const key of ['types', 'import', 'default']) {
    if (key in obj) {
      const found = resolveTypesExportField(obj[key]);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Resolves a package's TypeScript declaration entry (`exports.types`, `types`, `typings`, or
 * sibling `.d.ts`) from a runtime resolution inside `MutableMemoryFileSystem`.
 */
export function resolveTypesForPackage(req: IResolveTypesRequest): string | null {
  const { fs, pkgDir, subPath, runtimeResolved } = req;
  const pkg = readPackageJson(fs, pkgDir);
  if (pkg) {
    const exportsField = pkg.exports;
    const exportKey = subPath ? `./${subPath}` : '.';
    if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
      const map = exportsField as Record<string, unknown>;
      const target = exportKey in map ? resolveTypesExportField(map[exportKey]) : null;
      if (target) {
        const candidate = normalizeVirtualPath(path.join(pkgDir, target));
        if (fs.files.has(candidate)) return candidate;
      }
    }
    if (!subPath) {
      for (const field of ['types', 'typings']) {
        const val = pkg[field];
        if (typeof val !== 'string') continue;
        const candidate = normalizeVirtualPath(path.join(pkgDir, val));
        if (fs.files.has(candidate)) return candidate;
      }
    }
  }
  const siblingDts = runtimeResolved.replace(/\.(?:mjs|cjs|js)$/, '.d.ts');
  return siblingDts !== runtimeResolved && fs.files.has(siblingDts) ? siblingDts : null;
}

export function splitBareSpecifier(specifier: string): { readonly pkgName: string; readonly subPath: string } {
  const parts = specifier.split('/');
  if (specifier.startsWith('@') && parts.length >= 2) {
    return { pkgName: `${parts[0]}/${parts[1]}`, subPath: parts.slice(2).join('/') };
  }
  return { pkgName: parts[0], subPath: parts.slice(1).join('/') };
}
