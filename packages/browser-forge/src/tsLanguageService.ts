import type ts from 'typescript';
import { path } from './nodeApiBrowser';
import { normalizeVirtualPath } from './mutableMemoryFileSystem';
import type { MutableMemoryFileSystem } from './mutableMemoryFileSystem';
import { findEnclosingPackageDir, resolveTypesForPackage, splitBareSpecifier } from './tsTypeResolution';

const TS_SOURCE_RE = /\.(?:ts|tsx)$/;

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

function isDelegatedTypeSpecifier(specifier: string): boolean {
  return specifier.startsWith('.')
    || specifier.startsWith('/')
    || specifier === 'react'
    || specifier.startsWith('react/')
    || specifier === 'react-dom'
    || specifier.startsWith('react-dom/')
    || specifier === 'csstype';
}

function tsExtensionOf(tsMod: typeof ts, filePath: string): ts.Extension {
  if (filePath.endsWith('.d.ts')) return tsMod.Extension.Dts;
  if (filePath.endsWith('.tsx')) return tsMod.Extension.Tsx;
  if (filePath.endsWith('.ts')) return tsMod.Extension.Ts;
  if (filePath.endsWith('.json')) return tsMod.Extension.Json;
  return tsMod.Extension.Js;
}

function createCompilerOptions(tsMod: typeof ts, typesDir: string): ts.CompilerOptions {
  return {
    target: tsMod.ScriptTarget.ESNext,
    module: tsMod.ModuleKind.ESNext,
    moduleResolution: tsMod.ModuleResolutionKind.Bundler,
    jsx: tsMod.JsxEmit.ReactJSX,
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
    typeRoots: [normalizeVirtualPath(typesDir)],
  };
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

  private readonly resolver: IPackageResolverLike;

  private readonly service: ts.LanguageService;

  constructor(options: ITsLanguageServiceOptions) {
    this.tsMod = options.ts;
    this.fs = options.fs;
    this.root = normalizeVirtualPath(options.root);
    this.resolver = options.resolver;

    const compilerOptions = createCompilerOptions(this.tsMod, options.typesDir);
    const resolutionCache = this.tsMod.createModuleResolutionCache(this.root, (s) => s, compilerOptions);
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
      resolveModuleNames: (...args) => {
        const [moduleNames, containingFile, , , opts] = args;
        const normContaining = normalizeVirtualPath(containingFile);
        return moduleNames.map((specifier) => {
          const custom = this.resolveCustomModule(specifier, normContaining);
          if (custom) return custom;
          return this.tsMod.resolveModuleName(specifier, normContaining, opts, host, resolutionCache).resolvedModule;
        });
      },
    };

    this.service = this.tsMod.createLanguageService(host, this.tsMod.createDocumentRegistry());
  }

  paletteSourceFiles(): string[] {
    const tilesDir = path.join(this.root, 'tiles');
    return this.fs.listFiles(tilesDir).filter((f) => TS_SOURCE_RE.test(f) && !f.endsWith('.d.ts'));
  }

  check(targetFiles?: readonly string[] | null): ITypecheckResult {
    const started = performance.now();
    const files = targetFiles && targetFiles.length
      ? targetFiles.map((f) => normalizeVirtualPath(f)).filter((f) => TS_SOURCE_RE.test(f) && this.fs.files.has(f))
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

  private resolveCustomModule(specifier: string, containingFile: string): ts.ResolvedModuleFull | undefined {
    if (isDelegatedTypeSpecifier(specifier)) return undefined;
    try {
      const runtimePath = this.resolver.resolve(specifier, path.dirname(containingFile), 'import');
      if (!runtimePath) return undefined;
      const normalizedRuntime = normalizeVirtualPath(runtimePath);
      if (!this.fs.files.has(normalizedRuntime)) return undefined;

      let chosen = normalizedRuntime;
      if (!TS_SOURCE_RE.test(chosen)) {
        const pkgDir = findEnclosingPackageDir(this.fs, normalizedRuntime);
        if (pkgDir) {
          const { subPath } = splitBareSpecifier(specifier);
          const typesPath = resolveTypesForPackage({ fs: this.fs, pkgDir, subPath, runtimeResolved: normalizedRuntime });
          if (typesPath) chosen = typesPath;
        }
      }
      return {
        resolvedFileName: chosen,
        extension: tsExtensionOf(this.tsMod, chosen),
        isExternalLibraryImport: !chosen.startsWith(`${this.root}/`),
      };
    } catch {
      // fallback: let TypeScript's standard module resolver handle unresolved custom specifiers
      return undefined;
    }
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
