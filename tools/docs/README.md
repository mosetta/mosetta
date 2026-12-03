# tools/docs

The documentation that lives in the code's doc comments, gathered over the repository's public
packages and their tile palettes. The scanner itself is `@mosetta/build/docs`; this tool runs it
over the repository.

```
node tools/docs/docs.mjs check             # every link leads somewhere, no internal notes leak (pnpm run check)
node tools/docs/docs.mjs list              # what is documented, by package
node tools/docs/docs.mjs emit [--only P]   # docs.md in every documented package (pnpm docs) — before publishing; not committed
node tools/docs/docs.mjs site [--out DIR]  # one document of everything: mosetta.md and index.html (default build/docs)
```

A `/** */` comment whose first line opens with `@doc`, `@topic`, `@howto`, `@example` or
`@pitfall` is documentation; every other comment is for whoever edits the code. Inside any doc
comment body or conceptual guide (`apps/docs/guides/*.md`), authors can also embed first-class
interactive tiles and callouts:

- `@preview <package>/<tile> [| Title |] { ...props }` or a fenced ```` ```preview ```` block —
  embeds the target Mosetta tile live inside `@mosetta/docs/liveExample` (with Preview, Live Props, and Code
  tabs). Validated by `docs:check` against every palette in the repository.
- `@callout <why|tip|note|warning> | Title | Body` or a fenced ```` ```callout ```` block —
  renders a native `@mosetta/docs/callout` tile.

The rules for a tile's author are in `packages/react/AUTHORING.md` ("Documenting a tile"); a
package's module is a source file under `src` with a `@doc`, addressed `<package>/<path without extension>`.

`gather.mjs` gathers the documentation (the packages, their modules, one index of links);
`markdown.mjs` reads Markdown into blocks and draws them as HTML — enough for text written in
comments.

## The documentation site

The same documentation as a site on the platform: the platform's own site `docs`, a page for each
documented package (`/core`, `/ui-kit-react`) and a home page listing them. Prose is the tile kit's
blocks; a heading a link lands on and a code sample are the site palette's own (`apps/docs`,
package `@mosetta/docs`). A `{@link}` leads to `#anchor` on its own page and to `/<package>#anchor` across
pages; a block's page ends with its settings, as its released version describes them.

```
node tools/docs/compose.mjs --cabinet https://platform.mosetta.dev --api https://api.mosetta.dev            # drafts, preview links printed
node tools/docs/compose.mjs --cabinet https://platform.mosetta.dev --api https://api.mosetta.dev --publish  # and published
node tools/docs/compose.mjs … --only core,react                                                             # some pages only
```

It goes through the installation's MCP server, signed in as the CLI is (`mosetta login`). The
pages are the code's: a run puts the code's content inside the site's frame (its theme) and a hand
edit does not survive the next run. `sitePages.mjs` lays the pages out and reads nothing — the
composer names the blocks (the newest the site has) and sends the pages.
