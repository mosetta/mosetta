# tools/docs

The documentation that lives in the code's doc comments, gathered over the repository's public
packages and their tile palettes. The scanner itself is `@mosetta/build/docs`; this tool runs it
over this repository and the three palette versions pinned in the root devDependencies.

```
node tools/docs/docs.mjs check             # every link leads somewhere, no internal notes leak (pnpm run check)
pnpm docs:export [--out DIR]              # portable snapshot and referenced diagrams (default build/reference)
node tools/docs/docs.mjs list              # what is documented, by package
node tools/docs/docs.mjs emit [--only P]   # docs.md in each local package (pnpm docs) — before publishing; not committed
node tools/docs/docs.mjs site [--out DIR]  # one document of everything: mosetta.md and index.html (default build/docs)
```

A `/** */` comment whose first line opens with `@doc`, `@topic`, `@howto`, `@example` or
`@pitfall` is documentation; every other comment is for whoever edits the code. Inside any doc
comment body, authors can also embed first-class
interactive tiles and callouts:

- `@preview <package>/<tile> [| Title |] { ...props }` or a fenced ```` ```preview ```` block —
  embeds the target Mosetta tile live inside `@mosetta/docs/liveExample` (with Preview, Live Props, and Code
  tabs). Validated by `docs:check` against local and installed palettes.
- `@callout <why|tip|note|warning> | Title | Body` or a fenced ```` ```callout ```` block —
  renders a native `@mosetta/docs/callout` tile.

The rules for a tile's author are in `packages/react/AUTHORING.md` ("Documenting a tile"); a
package's module is a source file under `src` with a `@doc`, addressed `<package>/<path without extension>`.

`gather.mjs` gathers the documentation (the packages, their modules, one index of links);
`markdown.mjs` reads Markdown into blocks and draws them as HTML — enough for text written in
comments.

## Portable reference

`pnpm docs:export` checks links and directives, then writes `api-v1.json` and copies
the referenced images from package `docs-assets/` folders. The snapshot contains
the schema version, SDK version, documented public packages and their modules, tile
addresses, image checksums, and shared page declarations pinned to editor and UI
kit versions. The npm release workflow uploads this directory as
`api-v1-<commit>` before stamping any temporary prerelease versions.

The [documentation site](https://github.com/mosetta/docs) owns its guides,
tiles, page builder, tests and stage workflow. Update its `reference/` directory
from the exported artifact. A guide-only change requires no new export.
