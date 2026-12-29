# @mosetta/build

> **Internal host seam:** This package is part of the Mosetta build toolchain, not the public Author SDK. Direct imports from user tiles are rejected by `mosetta build` preflight and carry no semver stability guarantees for external tile authors.

The core of the tile forge: builds a tile palette — its tile side artifacts, their dependency
closure, the tile host descriptor (`modules.json`) — and holds the release rules every publisher
runs. Environment-agnostic: the file system and the bundling engine are supplied from outside, so
the same build runs in node (`@mosetta/cli`), in CI or in a platform's build container.

## Reproducible builds

Keep build inputs inside the project. Native SSR and settings builds ignore
ambient TypeScript options above the project root when no project configuration
is present. If your workspace relies on a parent for TypeScript path aliases,
add a project `tsconfig.json` with an explicit `extends` and include the referenced
configuration in the build environment. Custom SSR and settings read their
configuration through the build filesystem. The generated default SSR uses
framework settings. Portable builds require the referenced configurations
and dependencies to be available to the package resolver.

Private source maps are stored alongside the corresponding artifact path in
private storage. Public scripts contain no generated map URL. A build hook
requesting linked or inline maps via `esbuildOptions` gets external maps where
supported. The page loader always builds without a map. Telemetry uses the
artifact path and release to select a map. Treat changes to maps and asset lists
as release changes and publish a new version for previously released packages.

## Entry points

| Entry | What it holds |
|---|---|
| `@mosetta/build` | `build(root, options)` |
| `@mosetta/build/release` | the release rules: a released version never changes, descriptors only grow, a descriptor is written over exactly the copy the plan was made from; `planRelease`, `release`, the push manifest, `checkPaletteBuild` |
| `@mosetta/build/archive` | a build from a packed archive of sources, lock and packages |
| `@mosetta/build/fileSystem`, `./scanner`, `./packagesResolver`, `./artifactCache` | the ports and helpers a host builds with |

## Publishing package versions

The publisher binds the files and generated manifests for a version on both sides before it writes
any of them. When a version has public files, its public binding contains only the digest of the
private binding. A retry can omit bound files whose stored bytes already match. An interrupted
release needs the accepted build to supply any files it has yet to write.

Both stores must support atomic conditional writes. The publisher accepts the HTTPS S3 API
endpoints for Amazon S3 and Cloudflare R2, or a store adapter that declares
`x-mosetta-release-contract: atomic-v1` on reads of the reserved contract object. It checks both
stores before attempting a write and then verifies that preconditions work through the actual
write path.

Publishing a build with an already released descriptor keeps the files from the original release,
including styles, source maps and assets associated with that descriptor. A release reporting the
descriptor as unchanged has kept those bytes. Raise the package version to publish updated files.
