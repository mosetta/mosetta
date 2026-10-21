# @mosetta/build

The core of the tile forge: builds a tile palette — its tile side artifacts, their dependency
closure, the tile host descriptor (`modules.json`) — and holds the release rules every publisher
runs. Environment-agnostic: the file system and the bundling engine are supplied from outside, so
the same build runs in node (`@mosetta/cli`), in CI or in a platform's build container.

## Entry points

| Entry | What it holds |
|---|---|
| `@mosetta/build` | `build(root, options)` |
| `@mosetta/build/release` | the release rules: a released version never changes, descriptors only grow, a descriptor is written over exactly the copy the plan was made from; `planRelease`, `release`, the push manifest, `checkPaletteBuild` |
| `@mosetta/build/archive` | a build from a packed archive of sources, lock and packages |
| `@mosetta/build/fileSystem`, `./scanner`, `./packagesResolver`, `./artifactCache` | the ports and helpers a host builds with |
