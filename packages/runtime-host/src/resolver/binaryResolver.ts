import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuntimeHostError } from '../errors/runtimeHostError';
import type { IResolvedRuntimeBinary, IRuntimeBinaryResolveOptions } from '../types/runtimeTypes';

const SUPPORTED_PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  'darwin-arm64': '@mosetta/runtime-host-darwin-arm64',
  'linux-x64': '@mosetta/runtime-host-linux-x64',
  'linux-arm64': '@mosetta/runtime-host-linux-arm64',
  'win32-x64': '@mosetta/runtime-host-win32-x64',
};

function defaultPackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

function binaryNameForPlatform(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'mosetta-rt.exe' : 'mosetta-rt';
}

function defaultResolvePackage(specifier: string, binName: string): string | null {
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve(`${specifier}/package.json`);
    const pkgDir = path.dirname(pkgJsonPath);
    const direct = path.join(pkgDir, 'bin', binName);
    if (fs.existsSync(direct)) return direct;
    const flat = path.join(pkgDir, binName);
    return fs.existsSync(flat) ? flat : null;
  } catch {
    // safe: optional platform package is not installed in this environment
    return null;
  }
}

function resolveOverride(
  options: IRuntimeBinaryResolveOptions,
  exists: (candidate: string) => boolean,
  env: NodeJS.ProcessEnv,
): IResolvedRuntimeBinary | null {
  if (options.binaryPath) {
    const explicit = path.resolve(options.binaryPath);
    if (exists(explicit)) return { path: explicit, source: 'explicit' };
    throw new RuntimeHostError('BINARY_NOT_FOUND', `mosetta-rt binary not found at explicit path: ${explicit}`);
  }
  const fromEnv = env.MOSETTA_RT_BIN?.trim();
  if (fromEnv) {
    const resolvedEnv = path.resolve(fromEnv);
    if (exists(resolvedEnv)) return { path: resolvedEnv, source: 'env' };
    throw new RuntimeHostError('BINARY_NOT_FOUND', `MOSETTA_RT_BIN does not exist: ${resolvedEnv}`);
  }
  return null;
}

/**
 * Resolves the `mosetta-rt` executable path in strict precedence order:
 * 1. Explicit `binaryPath` option
 * 2. `MOSETTA_RT_BIN` environment variable
 * 3. Local Cargo release / debug build under `packages/runtime-host/native/target/`
 * 4. Platform optionalDependencies package (`@mosetta/runtime-host-{darwin-arm64,linux-x64,linux-arm64,win32-x64}`)
 */
export class RuntimeBinaryResolver {
  static resolve(options: IRuntimeBinaryResolveOptions = {}): IResolvedRuntimeBinary {
    const exists = options.existsSync ?? fs.existsSync;
    const env = options.env ?? process.env;
    const override = resolveOverride(options, exists, env);
    if (override) return override;

    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    const pkgRoot = options.packageRoot ?? defaultPackageRoot();
    const binName = binaryNameForPlatform(platform);
    const resolvePkg = options.resolvePackage ?? ((spec: string) => defaultResolvePackage(spec, binName));

    const releaseBin = path.join(pkgRoot, 'native', 'target', 'release', binName);
    if (exists(releaseBin)) return { path: releaseBin, source: 'local-release' };

    const debugBin = path.join(pkgRoot, 'native', 'target', 'debug', binName);
    if (exists(debugBin)) return { path: debugBin, source: 'local-debug' };

    const targetKey = `${platform}-${arch}`;
    const pkgName = SUPPORTED_PLATFORM_PACKAGES[targetKey];
    const fromPkg = pkgName ? resolvePkg(pkgName) : null;
    if (fromPkg && exists(fromPkg)) return { path: fromPkg, source: 'optional-package' };

    throw new RuntimeHostError(
      'BINARY_NOT_FOUND',
      `Could not locate mosetta-rt binary for ${targetKey}. Set MOSETTA_RT_BIN or run "cargo build --manifest-path packages/runtime-host/native/Cargo.toml -p mosetta-rt".`,
    );
  }
}

/** Convenience wrapper around `RuntimeBinaryResolver.resolve`. */
export function resolveRuntimeBinary(options: IRuntimeBinaryResolveOptions = {}): IResolvedRuntimeBinary {
  return RuntimeBinaryResolver.resolve(options);
}
