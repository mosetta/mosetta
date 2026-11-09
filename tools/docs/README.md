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
`@pitfall` is documentation; every other comment is for whoever edits the code. The rules for a
tile's author are in `packages/react/AUTHORING.md` ("Documenting a tile"); a package's module is a
source file under `src` with a `@doc`, addressed `<package>/<path without extension>`.

`markdown.mjs` is the small Markdown renderer the site uses — enough for text written in comments.
