# @mosetta/host-platform

## 0.0.22

### Patch Changes

- Updated dependencies [b18fd0f]
  - @mosetta/scaffold@0.0.14
  - @mosetta/build@0.0.61
  - @mosetta/content@0.0.61
  - @mosetta/core@0.0.61
  - @mosetta/identity@0.0.61
  - @mosetta/stores@0.0.61
  - @mosetta/server@0.0.61
  - @mosetta/server-action@0.0.61
  - @mosetta/settings@0.0.61
  - @mosetta/tar@0.0.61
  - @mosetta/tenancy@0.0.61
  - @mosetta/browser-forge@0.0.21
  - @mosetta/github@0.0.10
  - @mosetta/models@0.0.11
  - @mosetta/telemetry-core@0.0.2
  - @mosetta/web-scout@0.0.10

## 0.0.20

- Return actionable feedback when a GitHub connection did not start in Mosetta.

## 0.0.19

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.58
  - @mosetta/content@0.0.58
  - @mosetta/build@0.0.58
  - @mosetta/browser-forge@0.0.19
  - @mosetta/github@0.0.9
  - @mosetta/identity@0.0.58
  - @mosetta/models@0.0.10
  - @mosetta/server@0.0.58
  - @mosetta/server-action@0.0.58
  - @mosetta/settings@0.0.58
  - @mosetta/stores@0.0.58
  - @mosetta/telemetry@0.0.12
  - @mosetta/tenancy@0.0.58
  - @mosetta/web-scout@0.0.9
  - @mosetta/tar@0.0.58

## 0.0.18

### Patch Changes

- Freeze Layer 2 Author SDK entrypoints with `.api.txt` snapshots and build preflight guards (PM-0031), add portable mark-and-sweep operator GC with `POST /v1/operator/gc` and `mosetta operator gc` (PM-0035), and unify 3-adapter contract parity verification (PM-0032).
- Updated dependencies
  - @mosetta/core@0.0.57
  - @mosetta/browser-forge@0.0.18
  - @mosetta/content@0.0.57
  - @mosetta/github@0.0.8
  - @mosetta/identity@0.0.57
  - @mosetta/models@0.0.9
  - @mosetta/server@0.0.57
  - @mosetta/server-action@0.0.57
  - @mosetta/settings@0.0.57
  - @mosetta/stores@0.0.57
  - @mosetta/telemetry@0.0.11
  - @mosetta/tenancy@0.0.57
  - @mosetta/web-scout@0.0.8
  - @mosetta/build@0.0.57
  - @mosetta/tar@0.0.57

## 0.0.17

### Patch Changes

- Strict build/dev preflight & push schema diff (PM-0033), declarative settings migrations with mass palette upgrade & safe batch rollback (PM-0003), and bidirectional media sync in `mosetta content push/pull` (PM-0005).
- Updated dependencies
  - @mosetta/settings@0.0.56
  - @mosetta/build@0.0.56
  - @mosetta/server-action@0.0.56
  - @mosetta/core@0.0.56
  - @mosetta/content@0.0.56
  - @mosetta/tenancy@0.0.56
  - @mosetta/server@0.0.56
  - @mosetta/browser-forge@0.0.17
  - @mosetta/github@0.0.7
  - @mosetta/identity@0.0.56
  - @mosetta/models@0.0.8
  - @mosetta/stores@0.0.56
  - @mosetta/telemetry@0.0.10
  - @mosetta/web-scout@0.0.7
  - @mosetta/tar@0.0.56

## 0.0.16

### Patch Changes

- Add declarative `capabilities` and `optionalCapabilities` (`'block.settings' | 'content.read' | 'host.outbound'`) on `@DiServerAction` and `@DiServerStreamAction`, emit them into palette manifests at `mosetta build` with build-time parity verification against `ServerActionToken.blockContext`, remove `scope` from `useServerAction` / `useServerActionCall` in favor of automatic page-wide query deduplication, skip `BlockReader` / `siteManifestFor` unless `'block.settings'` is declared, and replace hardcoded action allowlists in `hostExecution.ts` with declarative capability evaluation and `capabilityPolicy`.
- Updated dependencies
  - @mosetta/server-action@0.0.55
  - @mosetta/build@0.0.55
  - @mosetta/server@0.0.55
  - @mosetta/content@0.0.55
  - @mosetta/tenancy@0.0.55
  - @mosetta/core@0.0.55
  - @mosetta/identity@0.0.55
  - @mosetta/stores@0.0.55
  - @mosetta/settings@0.0.55
  - @mosetta/tar@0.0.55
  - @mosetta/browser-forge@0.0.16
  - @mosetta/github@0.0.6
  - @mosetta/models@0.0.7
  - @mosetta/telemetry@0.0.9
  - @mosetta/web-scout@0.0.6

## 0.0.15

### Patch Changes

- Reduce Workbench HTML GET and ServerAction latency across VPS and Cloudflare stages: non-blocking default-service bootstrap, service connection brand caching with NATS invalidation, per-request host identity memoization, trimmed editor execution grants, single-batch pages+prefabs listing, and conditional VPS manifest generation caching.
- Updated dependencies
  - @mosetta/server@0.0.54
  - @mosetta/tenancy@0.0.54
  - @mosetta/build@0.0.54
  - @mosetta/content@0.0.54
  - @mosetta/core@0.0.54
  - @mosetta/identity@0.0.54
  - @mosetta/stores@0.0.54
  - @mosetta/server-action@0.0.54
  - @mosetta/settings@0.0.54
  - @mosetta/tar@0.0.54
  - @mosetta/browser-forge@0.0.15
  - @mosetta/github@0.0.5
  - @mosetta/models@0.0.6
  - @mosetta/telemetry@0.0.8
  - @mosetta/web-scout@0.0.5

## 0.0.14

### Patch Changes

- Cache immutable palette release manifests and revalidate index.json via conditionalGet with workerd-safe in-flight coalescing in ProjectPermissionCatalogues, and reuse request-scoped permissions in projectMemoryRuntime.

## 0.0.13

### Patch Changes

- Accelerate Workbench Home and host with O(1) batched SQL read authorization, page-scoped ServerAction deduplication, bundled Home memory endpoint, and workerd-safe in-flight coalescing.
- Updated dependencies
  - @mosetta/content@0.0.53
  - @mosetta/tenancy@0.0.53
  - @mosetta/server@0.0.53
  - @mosetta/server-action@0.0.53
  - @mosetta/build@0.0.53
  - @mosetta/core@0.0.53
  - @mosetta/identity@0.0.53
  - @mosetta/stores@0.0.53
  - @mosetta/settings@0.0.53
  - @mosetta/tar@0.0.53
  - @mosetta/browser-forge@0.0.14
  - @mosetta/github@0.0.4
  - @mosetta/models@0.0.5
  - @mosetta/telemetry@0.0.7
  - @mosetta/web-scout@0.0.4

## 0.0.12

### Patch Changes

- Stage auth allowlist, end-to-end traceId propagation, hybrid source map stack symbolication, external ServerAction and SSR diagnostics with `mosetta logs`, and read-only `mosetta doctor --env`.
- Updated dependencies
  - @mosetta/core@0.0.52
  - @mosetta/telemetry@0.0.6
  - @mosetta/browser-forge@0.0.13
  - @mosetta/content@0.0.52
  - @mosetta/github@0.0.3
  - @mosetta/identity@0.0.52
  - @mosetta/models@0.0.4
  - @mosetta/server@0.0.52
  - @mosetta/server-action@0.0.52
  - @mosetta/settings@0.0.52
  - @mosetta/stores@0.0.52
  - @mosetta/tenancy@0.0.52
  - @mosetta/web-scout@0.0.3
  - @mosetta/build@0.0.52
  - @mosetta/tar@0.0.52

## 0.0.10

### Patch Changes

- Updated dependencies
  - @mosetta/content@0.0.45
  - @mosetta/server-action@0.0.45
  - @mosetta/stores@0.0.45
  - @mosetta/server@0.0.45
  - @mosetta/tenancy@0.0.45
  - @mosetta/core@0.0.45
  - @mosetta/identity@0.0.45
  - @mosetta/settings@0.0.45
  - @mosetta/tar@0.0.45
  - @mosetta/browser-forge@0.0.11
  - @mosetta/github@0.0.2
  - @mosetta/models@0.0.2
  - @mosetta/telemetry@0.0.3
  - @mosetta/web-scout@0.0.2

## 0.0.9

### Patch Changes

- Updated dependencies
  - @mosetta/identity@0.0.43
  - @mosetta/tenancy@0.0.43
  - @mosetta/server-action@0.0.43
  - @mosetta/content@0.0.43
  - @mosetta/server@0.0.43
  - @mosetta/core@0.0.43
  - @mosetta/stores@0.0.43
  - @mosetta/settings@0.0.43
  - @mosetta/tar@0.0.43
  - @mosetta/browser-forge@0.0.9

## 0.0.8

### Patch Changes

- Updated dependencies
  - @mosetta/identity@0.0.42
  - @mosetta/tenancy@0.0.42
  - @mosetta/server-action@0.0.42
  - @mosetta/content@0.0.42
  - @mosetta/server@0.0.42
  - @mosetta/core@0.0.42
  - @mosetta/stores@0.0.42
  - @mosetta/settings@0.0.42
  - @mosetta/tar@0.0.42
  - @mosetta/browser-forge@0.0.8

## 0.0.7

### Patch Changes

- @mosetta/content@0.0.41
- @mosetta/core@0.0.41
- @mosetta/identity@0.0.41
- @mosetta/stores@0.0.41
- @mosetta/server@0.0.41
- @mosetta/server-action@0.0.41
- @mosetta/settings@0.0.41
- @mosetta/tar@0.0.41
- @mosetta/tenancy@0.0.41
- @mosetta/browser-forge@0.0.7

## 0.0.6

### Patch Changes

- @mosetta/content@0.0.40
- @mosetta/core@0.0.40
- @mosetta/identity@0.0.40
- @mosetta/stores@0.0.40
- @mosetta/server@0.0.40
- @mosetta/server-action@0.0.40
- @mosetta/settings@0.0.40
- @mosetta/tar@0.0.40
- @mosetta/tenancy@0.0.40
- @mosetta/browser-forge@0.0.6

## 0.0.5

### Patch Changes

- Replace Rollup and SystemJS with a unified esbuild build pipeline, passive factory artifacts (`globalThis.__mosetta__`), unified `@mosetta/runtime/loader` with native browser SRI, and AST-rewritten lazy dynamic `import()` (`__meta.import()` and `lazyDependencies`).
- Updated dependencies
  - @mosetta/server@0.0.39
  - @mosetta/browser-forge@0.0.5
  - @mosetta/server-action@0.0.39
  - @mosetta/content@0.0.39
  - @mosetta/tenancy@0.0.39
  - @mosetta/core@0.0.39
  - @mosetta/identity@0.0.39
  - @mosetta/stores@0.0.39
  - @mosetta/settings@0.0.39
  - @mosetta/tar@0.0.39

## 0.0.4

### Patch Changes

- Add CI/CD delivery templates (GitHub Actions & GitLab CI), palette GUID identity with multi-brand palettes per project, and named draft channels with automatic revision cleanup.
- Updated dependencies
  - @mosetta/content@0.0.38
  - @mosetta/server@0.0.38
  - @mosetta/tenancy@0.0.38
  - @mosetta/core@0.0.38
  - @mosetta/identity@0.0.38
  - @mosetta/stores@0.0.38
  - @mosetta/server-action@0.0.38
  - @mosetta/settings@0.0.38
  - @mosetta/tar@0.0.38
  - @mosetta/browser-forge@0.0.4

## 0.0.3

### Patch Changes

- @mosetta/content@0.0.37
- @mosetta/core@0.0.37
- @mosetta/identity@0.0.37
- @mosetta/stores@0.0.37
- @mosetta/server@0.0.37
- @mosetta/server-action@0.0.37
- @mosetta/settings@0.0.37
- @mosetta/tar@0.0.37
- @mosetta/tenancy@0.0.37
- @mosetta/browser-forge@0.0.3

## 0.0.2

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.36
  - @mosetta/identity@0.0.36
  - @mosetta/server-action@0.0.36
  - @mosetta/content@0.0.36
  - @mosetta/server@0.0.36
  - @mosetta/settings@0.0.36
  - @mosetta/tenancy@0.0.36
  - @mosetta/stores@0.0.36
  - @mosetta/tar@0.0.36
  - @mosetta/browser-forge@0.0.2
