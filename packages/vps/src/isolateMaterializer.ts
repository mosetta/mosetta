import type { IWorkerCode, IWasmModule, TWorkerModule } from '@mosetta/server/types';
import { renderDenoGuardSource } from './denoGuardTemplate';
import { renderDenoEntrySource } from './denoIsolateTemplates';
import type { IEdgeRuntimeHost } from './edgeRuntimeTypes';
import { VpsRuntimeError } from './errors';

export interface IIsolateMaterializerOptions {
  readonly host: IEdgeRuntimeHost;
  readonly capHost?: string;
  readonly capPort: number;
  readonly publicReadOrigins: readonly string[];
  readonly publicReadToken: string;
}

const RESERVED_HARNESS_FILES = new Set([
  '__mosetta_guard.ts',
  'index.ts',
  'mosetta_glue.js',
  'import_map.json',
]);

function isWasmModule(mod: TWorkerModule): mod is IWasmModule {
  return typeof mod === 'object' && mod !== null && 'wasm' in mod && mod.wasm instanceof ArrayBuffer;
}

/** Validates an isolate-relative module filename, rejecting traversal, absolute paths, and NUL bytes. */
export function validateModuleFilename(name: string): string {
  if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0')) {
    throw new VpsRuntimeError(`Unsafe isolate module path: ${name}`);
  }
  for (const segment of name.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new VpsRuntimeError(`Unsafe isolate module path segment in: ${name}`);
    }
  }
  return name;
}

/**
 * Materializes `IWorkerCode` bundles (universal glue, user modules, `.wasm` binaries + wrappers,
 * import map, SSRF guard, and Deno entrypoint) onto the host filesystem.
 */
export class IsolateMaterializer {
  private readonly host: IEdgeRuntimeHost;

  private readonly capHost?: string;

  private readonly capPort: number;

  private readonly publicReadOrigins: readonly string[];

  private readonly publicReadToken: string;

  constructor(options: IIsolateMaterializerOptions) {
    this.host = options.host;
    this.capHost = options.capHost;
    this.capPort = options.capPort;
    this.publicReadOrigins = options.publicReadOrigins;
    this.publicReadToken = options.publicReadToken;
  }

  /** Writes all isolate files into `dir` and returns the generated `import_map.json` path if `.wasm` modules exist. */
  async materialize(dir: string, code: IWorkerCode): Promise<string | undefined> {
    await this.host.mkdir(dir, { recursive: true });
    const createdDirs = new Set<string>([dir]);
    const mainModule = code.mainModule || 'index.js';
    const wasmImports: Record<string, string> = {};

    for (const [rawName, mod] of Object.entries(code.modules)) {
      const safeName = validateModuleFilename(rawName);
      if (safeName === mainModule) {
        if (typeof mod !== 'string') {
          throw new VpsRuntimeError(`Main module "${mainModule}" must be JavaScript source`);
        }
        // Preserve the original universal glue untouched under mosetta_glue.js.
        await this.host.writeFile(`${dir}/mosetta_glue.js`, mod);
        continue;
      }
      if (RESERVED_HARNESS_FILES.has(safeName)) {
        throw new VpsRuntimeError(`Isolate module collides with reserved harness file: ${safeName}`);
      }

      await this.ensureParent(dir, safeName, createdDirs);
      await this.writeModule(dir, safeName, { mod, wasmImports });
    }

    const importMapPath = await this.writeImportMapIfNeeded(dir, wasmImports);
    const staticEnv = code.env && typeof code.env === 'object' ? code.env : {};
    await this.host.writeFile(
      `${dir}/__mosetta_guard.ts`,
      renderDenoGuardSource({
        capHost: this.capHost,
        capPort: this.capPort,
        publicReadOrigins: this.publicReadOrigins,
        publicReadToken: this.publicReadToken,
      }),
    );
    await this.host.writeFile(`${dir}/index.ts`, renderDenoEntrySource(staticEnv));
    return importMapPath;
  }

  private async ensureParent(dir: string, relativeFile: string, createdDirs: Set<string>): Promise<void> {
    const slash = relativeFile.lastIndexOf('/');
    if (slash <= 0) return;
    const parent = `${dir}/${relativeFile.slice(0, slash)}`;
    if (createdDirs.has(parent)) return;
    await this.host.mkdir(parent, { recursive: true });
    createdDirs.add(parent);
  }

  private async writeModule(
    dir: string,
    safeName: string,
    target: { readonly mod: TWorkerModule; readonly wasmImports: Record<string, string> },
  ): Promise<void> {
    if (isWasmModule(target.mod)) {
      const wasmBytes = new Uint8Array(target.mod.wasm);
      await this.host.writeFile(`${dir}/${safeName}`, wasmBytes);
      const wrapperName = `${safeName}.mjs`;
      const fileBasename = safeName.includes('/') ? safeName.slice(safeName.lastIndexOf('/') + 1) : safeName;
      const wrapperSource = `const bytes = Deno.readFileSync(new URL(${JSON.stringify(`./${fileBasename}`)}, import.meta.url));\nexport default new WebAssembly.Module(bytes);\n`;
      await this.host.writeFile(`${dir}/${wrapperName}`, wrapperSource);
      target.wasmImports[`./${safeName}`] = `./${wrapperName}`;
      return;
    }
    await this.host.writeFile(`${dir}/${safeName}`, target.mod);
  }

  private async writeImportMapIfNeeded(
    dir: string,
    wasmImports: Record<string, string>,
  ): Promise<string | undefined> {
    if (Object.keys(wasmImports).length === 0) return undefined;
    const importMapPath = `${dir}/import_map.json`;
    await this.host.writeFile(importMapPath, JSON.stringify({ imports: wasmImports }, null, 2));
    return importMapPath;
  }
}
