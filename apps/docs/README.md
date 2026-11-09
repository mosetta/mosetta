# mosetta documentation site

The blocks of mosetta's documentation site. The site is an ordinary site on the platform: its
pages are made of the tile kit's blocks (headings, texts, lists, tables, quotes, links, columns)
and of these two, and the words on them come from the doc comments in the framework's code.

- `anchorHeading` — a heading a link can land on: its words, an anchor (`#routing--specificity`),
  a `#` to copy the link, and a badge for the kind of part it opens (How to, Example, Pitfall).
- `code` — lines of code as written, with the language above them and a button that copies them.

The blocks are the site's tile palette (`brand: docs`). They are built over the platform's
released code and published through its API:

```bash
node ../../packages/cli/bin/mosetta.mjs build --root . --released https://code.mosetta.dev/platform/modules.json
node ../../packages/cli/bin/mosetta.mjs push --root . --target stage
```

The pages are laid out by `tools/docs/compose.mjs` from the documentation gathered over the
repository's packages, through the installation's MCP server.
