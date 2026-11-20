import type ts from 'typescript';
import { path } from './nodeApiBrowser';
import { normalizeVirtualPath } from './mutableMemoryFileSystem';
import type { MutableMemoryFileSystem } from './mutableMemoryFileSystem';

export interface IPackageResolverLike {
  resolve(specifier: string, fromDir: string, condition?: string | null): string | null;
}

export interface ITypeDiagnostic {
  readonly file: string | null;
  readonly line: number;
  readonly col: number;
  readonly code: number;
  readonly message: string;
}

export interface ITypecheckResult {
  readonly ok: boolean;
  readonly ms: number;
  readonly fileCount: number;
  readonly diagnostics: readonly ITypeDiagnostic[];
}

export interface ITsLanguageServiceOptions {
  readonly ts: typeof ts;
  readonly fs: MutableMemoryFileSystem;
  readonly root: string;
  readonly resolver: IPackageResolverLike;
  readonly libDir: string;
  readonly typesDir: string;
}

function readPackageJson(fs: MutableMemoryFileSystem, pkgDir: string): Record<string, unknown> | null {
  const text = fs.readText(path.join(pkgDir, 'package.json'));
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function findEnclosingPackageDir(fs: MutableMemoryFileSystem, filePath: string): string | null {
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
function resolveTypesForPackage(
  fs: MutableMemoryFileSystem,
  pkgDir: string,
  subPath: string,
  runtimeResolved: string,
): string | null {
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
  // Sibling .d.ts next to runtime .js/.mjs/.cjs
  const siblingDts = runtimeResolved.replace(/\.(?:mjs|cjs|js)$/, '.d.ts');
  if (siblingDts !== runtimeResolved && fs.files.has(siblingDts)) return siblingDts;
  return null;
}

function splitBareSpecifier(specifier: string): { readonly pkgName: string; readonly subPath: string } {
  const parts = specifier.split('/');
  if (specifier.startsWith('@') && parts.length >= 2) {
    return { pkgName: `${parts[0]}/${parts[1]}`, subPath: parts.slice(2).join('/') };
  }
  return { pkgName: parts[0], subPath: parts.slice(1).join('/') };
}

function tsExtensionOf(tsMod: typeof ts, filePath: string): ts.Extension {
  if (filePath.endsWith('.d.ts')) return tsMod.Extension.Dts;
  if (filePath.endsWith('.tsx')) return tsMod.Extension.Tsx;
  if (filePath.endsWith('.ts')) return tsMod.Extension.Ts;
  if (filePath.endsWith('.json')) return tsMod.Extension.Json;
  return tsMod.Extension.Js;
}

/**
 * Warm incremental TypeScript Language Service running directly over `MutableMemoryFileSystem`.
 * Shares the same file versions and `PackagesResolver` as `@mosetta/build`, checking edited files
 * in ~10–30 ms without touching disk.
 */
export class PaletteTypeChecker {
  private readonly tsMod: typeof ts;

  private readonly fs: MutableMemoryFileSystem;

  private readonly root: string;

  private readonly service: ts.LanguageService;

  constructor(options: ITsLanguageServiceOptions) {
    this.tsMod = options.ts;
    this.fs = options.fs;
    this.root = normalizeVirtualPath(options.root);

    const compilerOptions: ts.CompilerOptions = {
      target: this.tsMod.ScriptTarget.ESNext,
      module: this.tsMod.ModuleKind.ESNext,
      moduleResolution: this.tsMod.ModuleResolutionKind.Bundler,
      jsx: this.tsMod.JsxEmit.ReactJSX,
      jsxImportSource: 'react',
      strict: true,
      allowJs: true,
      skipLibCheck: true,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
      resolveJsonModule: true,
      isolatedModules: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      noEmit: true,
      lib: ['lib.dom.d.ts', 'lib.dom.iterable.d.ts', 'lib.esnext.d.ts'],
      typeRoots: [normalizeVirtualPath(options.typesDir)],
    };

    const resolutionCache = this.tsMod.createModuleResolutionCache(this.root, (s) => s, compilerOptions);

    const resolveCustom = (specifier: string, containingFile: string): ts.ResolvedModuleFull | undefined => {
      if (specifier.startsWith('.') || specifier.startsWith('/')) return undefined;
      if (specifier === 'react' || specifier.startsWith('react/') || specifier === 'react-dom' || specifier.startsWith('react-dom/') || specifier === 'csstype') {
        return undefined;
      }
      try {
        const fromDir = path.dirname(containingFile);
        const runtimePath = options.resolver.resolve(specifier, fromDir, 'import');
        if (!runtimePath) return undefined;
        const normalizedRuntime = normalizeVirtualPath(runtimePath);
        if (!this.fs.files.has(normalizedRuntime)) return undefined;

        let chosen = normalizedRuntime;
        if (!chosen.endsWith('.ts') && !chosen.endsWith('.tsx')) {
          const pkgDir = findEnclosingPackageDir(this.fs, normalizedRuntime);
          if (pkgDir) {
            const { subPath } = splitBareSpecifier(specifier);
            const typesPath = resolveTypesForPackage(this.fs, pkgDir, subPath, normalizedRuntime);
            if (typesPath) chosen = typesPath;
          }
        }

        return {
          resolvedFileName: chosen,
          extension: tsExtensionOf(this.tsMod, chosen),
          isExternalLibraryImport: !chosen.startsWith(`${this.root}/`),
        };
      } catch {
        return undefined;
      }
    };

    const libDir = normalizeVirtualPath(options.libDir);
    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => this.paletteSourceFiles(),
      getScriptVersion: (fileName) => this.fs.versionOf(fileName),
      getScriptSnapshot: (fileName) => {
        const text = this.fs.readText(fileName);
        return text === undefined ? undefined : this.tsMod.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => this.root,
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: (opts) => path.join(libDir, this.tsMod.getDefaultLibFileName(opts)),
      fileExists: (fileName) => this.fs.files.has(normalizeVirtualPath(fileName)),
      readFile: (fileName) => this.fs.readText(fileName),
      directoryExists: (dirName) => this.fs.isDirectory(dirName),
      getDirectories: (dirName) => {
        const norm = normalizeVirtualPath(dirName);
        if (!this.fs.isDirectory(norm)) return [];
        return this.fs.readDir(norm).filter((entry) => entry.isDirectory).map((entry) => entry.name);
      },
      resolveModuleNames: (moduleNames, containingFile, _reused, _redirected, opts) => {
        const normContaining = normalizeVirtualPath(containingFile);
        return moduleNames.map((specifier) => {
          const custom = resolveCustom(specifier, normContaining);
          if (custom) return custom;
          const standard = this.tsMod.resolveModuleName(specifier, normContaining, opts, host, resolutionCache);
          return standard.resolvedModule;
        });
      },
    };

    this.service = this.tsMod.createLanguageService(host, this.tsMod.createDocumentRegistry());
  }

  paletteSourceFiles(): string[] {
    const tilesDir = path.join(this.root, 'tiles');
    return this.fs.listFiles(tilesDir).filter((f) => /\.(?:ts|tsx)$/.test(f) && !f.endsWith('.d.ts'));
  }

  check(targetFiles?: readonly string[] | null): ITypecheckResult {
    const started = performance.now();
    const files = targetFiles && targetFiles.length
      ? targetFiles.map((f) => normalizeVirtualPath(f)).filter((f) => /\.(?:ts|tsx)$/.test(f) && this.fs.files.has(f))
      : this.paletteSourceFiles();

    const diagnostics: ITypeDiagnostic[] = [];
    for (const file of files) {
      const list = [
        ...this.service.getSyntacticDiagnostics(file),
        ...this.service.getSemanticDiagnostics(file),
      ];
      for (const diag of list) {
        if (diag.category !== this.tsMod.DiagnosticCategory.Error) continue;
        diagnostics.push(this.formatDiagnostic(diag));
      }
    }
    return {
      ok: diagnostics.length === 0,
      ms: +(performance.now() - started).toFixed(1),
      fileCount: files.length,
      diagnostics,
    };
  }

  formatText(diagnostics: readonly ITypeDiagnostic[]): string {
    return diagnostics.map((d) => {
      const rel = d.file && d.file.startsWith(`${this.root}/`) ? d.file.slice(this.root.length + 1) : (d.file ?? '<unknown>');
      return `${rel}(${d.line},${d.col}): error TS${d.code}: ${d.message}`;
    }).join('\n');
  }

  dispose(): void {
    this.service.dispose();
  }

  private formatDiagnostic(diag: ts.Diagnostic): ITypeDiagnostic {
    const message = this.tsMod.flattenDiagnosticMessageText(diag.messageText, '\n');
    if (!diag.file || diag.start === undefined) {
      return { file: null, line: 0, col: 0, code: diag.code, message };
    }
    const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
    return {
      file: diag.file.fileName,
      line: line + 1,
      col: character + 1,
      code: diag.code,
      message,
    };
  }
}
