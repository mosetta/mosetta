import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Errors } from '@mosetta/core';
import type * as EsbuildTypes from 'esbuild';
import { RuntimeHostError } from '../errors/runtimeHostError';

export type TPlatformRoleName = 'idp' | 'auth' | 'api' | 'platform' | 'site';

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

function createWorkspaceResolvePlugin(repoRoot: string): EsbuildTypes.Plugin {
  const packagesDir = path.join(repoRoot, 'packages');
  const exportMap = new Map<string, string>();
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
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
    const repoRoot = options.repoRoot ?? defaultRepoRoot();
    const esbuild = loadEsbuild();
    const platform = options.platform ?? 'neutral';
    try {
      const result = await esbuild.build({
        entryPoints: [path.resolve(entryPath)],
        bundle: true,
        format: 'esm',
        platform,
        ...(platform === 'browser' ? { conditions: ['browser', 'import', 'default'] } : {}),
        mainFields: ['module', 'main'],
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
   * Builds real production Layer 3 system bundles (`sys:platform`, `sys:api`, `sys:auth`) for
   * standalone `mosetta-rt serve --bundles-dir <outDir>` and writes `<outDir>/manifest.json`
   * alongside `{platform,api,auth}.mjs`.
   */
  static async buildProductionBundles(
    outDir: string,
    options: IBundleEntryOptions = {},
  ): Promise<{ readonly outDir: string; readonly files: readonly string[] }> {
    const realDir = path.join(defaultPackageRoot(), 'src', 'platform', 'real');
    const bundleOpts: IBundleEntryOptions = { platform: 'browser', ...options };
    const [platform, api, auth] = await Promise.all([
      PlatformBundleBuilder.bundleEntry(path.join(realDir, 'realPlatformWorker.ts'), bundleOpts),
      PlatformBundleBuilder.bundleEntry(path.join(realDir, 'realApiWorker.ts'), bundleOpts),
      PlatformBundleBuilder.bundleEntry(path.join(realDir, 'realAuthWorker.ts'), bundleOpts),
    ]);
    const targetDir = path.resolve(outDir);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'platform.mjs'), platform, 'utf8');
    fs.writeFileSync(path.join(targetDir, 'api.mjs'), api, 'utf8');
    fs.writeFileSync(path.join(targetDir, 'auth.mjs'), auth, 'utf8');
    const manifest = {
      workers: [
        {
          tenantKey: 'sys:platform',
          entry: 'platform.mjs',
          modules: { 'platform.mjs': 'platform.mjs' },
          bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE', 'LOADER'],
          dbNamespace: 'registry',
        },
        {
          tenantKey: 'sys:api',
          entry: 'api.mjs',
          modules: { 'api.mjs': 'api.mjs' },
          bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE', 'LOADER'],
          dbNamespace: 'registry',
        },
        {
          tenantKey: 'sys:auth',
          entry: 'auth.mjs',
          modules: { 'auth.mjs': 'auth.mjs' },
          bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE'],
          dbNamespace: 'registry',
        },
      ],
    };
    fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    return {
      outDir: targetDir,
      files: ['manifest.json', 'platform.mjs', 'api.mjs', 'auth.mjs'],
    };
  }
}
