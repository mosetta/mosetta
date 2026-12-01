// Architectural invariants for @mosetta/browser-forge:
// - Strict untrusted-code isolation: `evaluate()` runs palette modules exclusively inside a hidden
//   `<iframe sandbox="allow-scripts">` WITHOUT `allow-same-origin` (`origin === "null"`), preventing
//   any access to cookies, storage, Cache API, or workbench DOM/origin.
// - Server-builder fallback: palettes using `git:`, `file:`, or `link:` dependencies or a custom
//   `mosetta.build.mjs` MUST fall back to the server builder rather than executing locally.
// - Supply-chain integrity: every npm `.tgz` tarball is verified against its SHA-512 integrity hash
//   (`verifyIntegrity`) before extraction or persistence in the browser Cache API.
export {
  BrowserForgeError,
  ForgeBuildError,
  ForgeFsError,
  ForgeLockError,
} from './errors';
export type {
  IBrowserForgeErrorOptions,
  IForgeErrorMetadata,
  TBrowserForgeErrorType,
} from './errors';
export { builtinModules, bytesToBase64, bytesToHex, crypto, path } from './nodeApiBrowser';
export type { IBrowserCrypto, IBrowserHash, IBrowserParsedPath, IBrowserPath } from './nodeApiBrowser';
export { MutableMemoryFileSystem, normalizeVirtualPath } from './mutableMemoryFileSystem';
export type { IDirEntry, ISyncPrefixDiff } from './mutableMemoryFileSystem';
export {
  compareSemver,
  depPathToFilename,
  isSupportedRange,
  isValidNpmPackageName,
  lockMatchesPackageJson,
  parseLockPackages,
  parseSemver,
  resolvePnpmLockV9,
  satisfiesRange,
  selectBestVersion,
} from './lockResolver';
export type {
  ILockPackageEntry,
  ILockResolveOptions,
  INpmAbbreviatedMetadata,
  INpmAbbreviatedVersion,
  ISemver,
  TLockResolveResult,
  TMetadataFetcher,
} from './lockResolver';
export { packageCacheKey, PackageStore, verifyIntegrity } from './packageStore';
export type { ICacheLike, IHydratePackagesOptions, IHydrationReport, IPackageStoreOptions } from './packageStore';
export { PaletteTypeChecker } from './tsLanguageService';
export type { IPackageResolverLike, ITypecheckResult, ITypeDiagnostic, ITsLanguageServiceOptions } from './tsLanguageService';
export { buildSandboxSrcdoc, createDomSandboxEvaluator, createPortEvaluate } from './sandboxEvaluate';
export type { IEvalRequest, IEvalResponse, ISandboxEvaluator } from './sandboxEvaluate';
export { BrowserForgeClient } from './client';
export type {
  IBrowserForgeAssets,
  IBrowserForgeConfig,
  IForgeBuildArtifact,
  IForgeBuildInput,
  IForgeBuildOutput,
} from './client';
