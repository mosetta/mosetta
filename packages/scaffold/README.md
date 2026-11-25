# @mosetta/scaffold

Pure, zero-dependency scaffolding templates and an atomic filesystem writer for Mosetta projects, tiles, and workbench pages.

## API

- **Validation & naming** (`validation.ts`): `validateTileName`, `validateBrandName`, `toPascalCase`, `toKebabCase`, `formatTileReference`, `TILE_NAME_RE`, `BRAND_NAME_RE`.
- **Tile generator** (`tile.ts`): `scaffoldTile(options)` returns a `Map<string, string>` of relative paths to file contents for UI, settings schema, CSS, and SQLite-backed server action facets.
- **Workbench generator** (`workbench.ts`): `scaffoldWorkbench(options)`, `workbenchPageDocument(editorVersion)`, `workbenchPageMeta(locked)`, and `editorVersionFromCatalog(entries)`.
- **Project generator** (`project.ts`): `scaffoldProject(options)` supports `starter`, `blank`, and `blog` templates.
- **Atomic writer** (`writer.ts`): `writeScaffoldFiles(rootDir, files, options)` validates paths against traversal and refuses conflicts with `ScaffoldConflictError` before writing any file.
