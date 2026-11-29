# @mosetta/scaffold

Pure, zero-dependency scaffolding templates and an atomic filesystem writer for Mosetta projects, tiles, and workbench pages.

## API

- **Validation & naming** (`validation.ts`): `ScaffoldNames` (`validateTileName`, `validateBrandName`, `toPascalCase`, `toKebabCase`, `normalizeVersion`, `formatTileReference`), `TILE_NAME_RE`, `BRAND_NAME_RE`, `RELEASE_VERSION_RE`.
- **Tile generator** (`tile.ts`): `new TileScaffold().generate(options)` returns a `Map<string, string>` of relative paths to file contents for UI, settings schema, CSS, and SQLite-backed server action facets.
- **Workbench generator** (`workbench.ts`): `WorkbenchScaffold` (`generate(options)`, `buildPageDocument(editorVersion)`, `buildPageMeta(locked)`, and `WorkbenchScaffold.editorVersionFromCatalog(entries)`).
- **Project generator** (`project.ts`): `new ProjectScaffold().generate(options)` supports `starter`, `blank`, and `blog` templates; `ProjectScaffold.generatePaletteId()`.
- **CI generator** (`ci.ts`): `new CiScaffold().generate(options)` supports GitHub Actions and GitLab CI; `CiScaffold.buildTokenUrl(options)`.
- **Atomic writer** (`writer.ts`): `new ScaffoldWriter().write(rootDir, files, options)` validates paths against traversal and refuses conflicts with `ScaffoldConflictError` before writing any file.
