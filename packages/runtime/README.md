# @mosetta/runtime

> **Internal host seam:** This package provides internal browser runtime plumbing for the Mosetta host and page loader. External tile authors should use the public Author SDK (`@mosetta/react`, `@mosetta/core`, `@mosetta/settings`, `@mosetta/di`, `@mosetta/server-action/core`, `@mosetta/server-action/server`, `@mosetta/content/i18n`, `@mosetta/testing`).

The browser runtime of mosetta: `start()` reads the page's envelope, installs the version resolver
on SystemJS (one copy of each singleton package per page, every tile at the base of the tile host
its descriptor names), loads the page's tiles and their stylesheets, and hands the tree to the
renderer. Framework-agnostic — the React mount lives in `@mosetta/react/start`.

| Entry | What it holds |
|---|---|
| `@mosetta/runtime/bootstrap` | `start()` and the resolver prolog |
| `@mosetta/runtime/resolver` | the version resolver |
| `@mosetta/runtime/tile-loader` | `createTileLoader` |
| `@mosetta/runtime/naming` | full tile names |
| `@mosetta/runtime/client`, `./dom` | the browser's helpers |

It ships to the browser as an ordinary package tile.
