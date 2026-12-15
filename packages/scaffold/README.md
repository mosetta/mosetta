# @mosetta/scaffold

Pure scaffolding templates and an atomic filesystem writer for Mosetta package-native projects, tiles, and workbench pages.

## API

- **Validation & naming** (`validation.ts`): `ScaffoldNames` (`validateTileName`, `validatePackageName`, `toPascalCase`, `toKebabCase`, `formatTileReference`), `TILE_NAME_RE`, `PACKAGE_NAME_RE`, `RELEASE_VERSION_RE`.
- **Tile generator** (`tile.ts`): `new TileScaffold().generate(options)` returns a `Map<string, string>` of relative paths to file contents for UI, settings schema, CSS, and SQLite-backed server action facets; `withTest: true` adds a starter test `tests/<name>.test.ts` on `@mosetta/testing`; `TileScaffold.registerPackageExport(packageJsonText, options)` registers newly added tiles in `package.json#exports`.
- **Workbench generator** (`workbench.ts`): `WorkbenchScaffold` (`generate(options)`, `buildPageDocument(editorVersion)`, `buildPageMeta(locked)`, and `WorkbenchScaffold.editorVersionFromCatalog(entries)`).
- **Project generator** (`project.ts`): `new ProjectScaffold().generate(options)` supports `starter`, `blank`, and `blog` templates using `package.json#exports` and `package.json#mosetta`; each project carries `pnpm-workspace.yaml` with the `esbuild` build allowance in the form pnpm 9, 10 and 11+ each read.
- **CI generator** (`ci.ts`): `new CiScaffold().generate(options)` supports GitHub Actions and GitLab CI; `CiScaffold.buildTokenUrl(options)`.
- **Atomic writer** (`writer.ts`): `new ScaffoldWriter().write(rootDir, files, options)` validates paths against traversal and refuses conflicts with `ScaffoldConflictError` before writing any file.
