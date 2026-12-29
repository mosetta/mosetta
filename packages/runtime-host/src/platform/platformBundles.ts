import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Errors } from '@mosetta/core';
import type * as EsbuildTypes from 'esbuild';
import { RuntimeHostError } from '../errors/runtimeHostError';

export type TPlatformRoleName = 'idp' | 'auth' | 'api' | 'platform' | 'site';

export interface IBundleFileDigest {
  readonly sha256: string;
  readonly bytes: number;
}

export interface IProductionBundlesManifest {
  readonly version: number;
  readonly files: Readonly<Record<string, IBundleFileDigest>>;
  readonly workers: readonly {
    readonly tenantKey: string;
    readonly entry: string;
    readonly modules: Readonly<Record<string, string>>;
    readonly sha256: Readonly<Record<string, string>>;
    readonly bindings: readonly string[];
    readonly dbNamespace: string;
  }[];
}

export interface IProductionBundlesResult {
  readonly outDir: string;
  readonly files: readonly string[];
  readonly manifest: IProductionBundlesManifest;
}

interface IBuildScriptModule {
  buildProductionPlatformBundles(opts: {
    readonly outDir: string;
    readonly minify?: boolean;
    readonly repoRoot?: string;
    readonly quiet?: boolean;
  }): Promise<IProductionBundlesResult>;
}

export interface IPlatformBundleSet {
  readonly idp: string;
  readonly auth: string;
  readonly api: string;
  readonly platform: string;
  readonly site?: string;
}

export interface IBundleEntryOptions {
  readonly platform?: 'neutral' | 'browser';
  readonly minify?: boolean;
  readonly repoRoot?: string;
}

function loadEsbuild(): typeof EsbuildTypes {
  const req = createRequire(import.meta.url);
  return req('esbuild') as typeof EsbuildTypes;
}

function defaultPackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

function defaultRepoRoot(): string {
  return path.resolve(defaultPackageRoot(), '../..');
}

function canonicalDir(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // safe: fall back to the resolved path when the target does not exist yet
    return resolved;
  }
}

function createWorkspaceResolvePlugin(repoRoot: string): EsbuildTypes.Plugin {
  const packagesDir = path.join(repoRoot, 'packages');
  const exportMap = new Map<string, string>();
  if (fs.existsSync(packagesDir)) {
    const entries = fs.readdirSync(packagesDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pkgJsonPath = path.join(packagesDir, entry.name, 'package.json');
      if (!fs.existsSync(pkgJsonPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        name?: string;
        exports?: Record<string, string>;
      };
      if (!pkg.name || !pkg.exports) continue;
      for (const [subpath, target] of Object.entries(pkg.exports)) {
        if (typeof target !== 'string') continue;
        const spec = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
        exportMap.set(spec, path.resolve(packagesDir, entry.name, target));
      }
    }
  }

  return {
    name: 'mosetta-workspace-resolve',
    setup(build): void {
      build.onResolve({ filter: /^@mosetta\// }, (args) => {
        const hit = exportMap.get(args.path);
        return hit ? { path: hit } : null;
      });
      build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
        path: 'cloudflare:workers',
        namespace: 'mosetta-cf-shim',
      }));
      build.onLoad({ filter: /.*/, namespace: 'mosetta-cf-shim' }, () => ({
        contents: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
        loader: 'js',
      }));
    },
  };
}

/**
 * Bundles real Mosetta Layer 3 system roles (`@mosetta/auth-service`, `@mosetta/tenancy`,
 * `@mosetta/host-platform`, `@mosetta/telemetry-core`) and arbitrary project ESM entries via
 * `esbuild` for execution inside `mosetta-rt` V8 isolates.
 */
export class PlatformBundleBuilder {
  static async bundleEntry(entryPath: string, options: IBundleEntryOptions = {}): Promise<string> {
    const repoRoot = canonicalDir(options.repoRoot ?? defaultRepoRoot());
    const resolvedEntry = canonicalDir(entryPath);
    const esbuild = loadEsbuild();
    const platform = options.platform ?? 'neutral';
    try {
      const result = await esbuild.build({
        absWorkingDir: repoRoot,
        entryPoints: [resolvedEntry],
        bundle: true,
        format: 'esm',
        platform,
        ...(platform === 'browser'
          ? {
            conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
            mainFields: ['browser', 'module', 'main'],
          }
          : { mainFields: ['module', 'main'] }),
        target: 'es2022',
        minify: options.minify ?? false,
        write: false,
        tsconfigRaw: JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
        nodePaths: [
          path.join(repoRoot, 'node_modules'),
          path.join(repoRoot, 'packages/react/node_modules'),
          path.join(repoRoot, 'packages/server-action/node_modules'),
        ],
        plugins: [createWorkspaceResolvePlugin(repoRoot)],
        logLevel: 'silent',
      });
      const out = result.outputFiles?.[0]?.text;
      if (!out) {
        throw new RuntimeHostError('BUNDLE_BUILD_FAILED', `esbuild produced no output for ${entryPath}`);
      }
      return out;
    } catch (caught) {
      const err = Errors.toError(caught);
      if (err instanceof RuntimeHostError) throw err;
      throw new RuntimeHostError('BUNDLE_BUILD_FAILED', `Failed to bundle ${entryPath}: ${err.message}`, {
        parentError: err,
      });
    }
  }

  static async buildAll(options: IBundleEntryOptions = {}): Promise<IPlatformBundleSet> {
    const workersDir = path.join(defaultPackageRoot(), 'src', 'platform', 'workers');
    const [idp, auth, api, platform, site] = await Promise.all([
      PlatformBundleBuilder.bundleEntry(path.join(workersDir, 'idpWorker.ts'), options),
      PlatformBundleBuilder.bundleEntry(path.join(workersDir, 'authWorker.ts'), options),
      PlatformBundleBuilder.bundleEntry(path.join(workersDir, 'apiWorker.ts'), options),
      PlatformBundleBuilder.bundleEntry(path.join(workersDir, 'platformWorker.ts'), options),
      PlatformBundleBuilder.bundleEntry(path.join(workersDir, 'siteWorker.ts'), options),
    ]);
    return { idp, auth, api, platform, site };
  }

  /**
   * Builds real production Layer 3 system bundles (`sys:platform`, `sys:api`, `sys:auth`) via
   * the single canonical `scripts/buildPlatformBundles.mjs` pipeline shared with Docker, writing
   * `bundles-manifest.json` (with SHA-256 digests) and compatibility `manifest.json` alongside
   * `{platform,api,auth}.mjs`.
   */
  static async buildProductionBundles(
    outDir: string,
    options: IBundleEntryOptions = {},
  ): Promise<IProductionBundlesResult> {
    const repoRoot = canonicalDir(options.repoRoot ?? defaultRepoRoot());
    const scriptPath = path.join(defaultPackageRoot(), 'scripts', 'buildPlatformBundles.mjs');
    try {
      const mod = (await import(pathToFileURL(scriptPath).href)) as IBuildScriptModule;
      return await mod.buildProductionPlatformBundles({
        outDir: path.resolve(outDir),
        minify: options.minify ?? false,
        repoRoot,
        quiet: true,
      });
    } catch (caught) {
      const err = Errors.toError(caught);
      if (err instanceof RuntimeHostError) throw err;
      throw new RuntimeHostError(
        'BUNDLE_BUILD_FAILED',
        `Failed to build production platform bundles: ${err.message}`,
        { parentError: err },
      );
    }
  }
}
