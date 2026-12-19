# @mosetta/runtime

## 0.0.61

### Patch Changes

- @mosetta/core@0.0.61
- @mosetta/di@0.0.61
- @mosetta/telemetry-core@0.0.2

## 0.0.58

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.58
  - @mosetta/telemetry@0.0.12
  - @mosetta/di@0.0.58

## 0.0.57

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.57
  - @mosetta/telemetry@0.0.11
  - @mosetta/di@0.0.57

## 0.0.56

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.56
  - @mosetta/telemetry@0.0.10
  - @mosetta/di@0.0.56

## 0.0.55

### Patch Changes

- @mosetta/core@0.0.55
- @mosetta/di@0.0.55
- @mosetta/telemetry@0.0.9

## 0.0.54

### Patch Changes

- @mosetta/core@0.0.54
- @mosetta/di@0.0.54
- @mosetta/telemetry@0.0.8

## 0.0.53

### Patch Changes

- @mosetta/core@0.0.53
- @mosetta/di@0.0.53
- @mosetta/telemetry@0.0.7

## 0.0.52

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.52
  - @mosetta/telemetry@0.0.6
  - @mosetta/di@0.0.52

## 0.0.45

### Patch Changes

- @mosetta/core@0.0.45
- @mosetta/di@0.0.45
- @mosetta/telemetry@0.0.3

## 0.0.43

### Patch Changes

- @mosetta/core@0.0.43
- @mosetta/di@0.0.43

## 0.0.42

### Patch Changes

- @mosetta/core@0.0.42
- @mosetta/di@0.0.42

## 0.0.41

### Patch Changes

- @mosetta/core@0.0.41
- @mosetta/di@0.0.41

## 0.0.40

### Patch Changes

- @mosetta/core@0.0.40
- @mosetta/di@0.0.40

## 0.0.39

### Patch Changes

- Replace Rollup and SystemJS with a unified esbuild build pipeline, passive factory artifacts (`globalThis.__mosetta__`), unified `@mosetta/runtime/loader` with native browser SRI, and AST-rewritten lazy dynamic `import()` (`__meta.import()` and `lazyDependencies`).
  - @mosetta/core@0.0.39
  - @mosetta/di@0.0.39

## 0.0.38

### Patch Changes

- @mosetta/core@0.0.38
- @mosetta/di@0.0.38

## 0.0.37

### Patch Changes

- @mosetta/core@0.0.37
- @mosetta/di@0.0.37

## 0.0.36

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.36
  - @mosetta/di@0.0.36

## 0.0.35

- Align framework dependencies with the identity and scoped content release.

## 0.0.34

### Patch Changes

- @mosetta/core@0.0.34
- @mosetta/di@0.0.34

## 0.0.33

### Patch Changes

- @mosetta/core@0.0.33
- @mosetta/di@0.0.33

## 0.0.32

### Patch Changes

- @mosetta/core@0.0.32
- @mosetta/di@0.0.32

## 0.0.31

### Patch Changes

- @mosetta/core@0.0.31
- @mosetta/di@0.0.31

## 0.0.30

### Patch Changes

- @mosetta/core@0.0.30
- @mosetta/di@0.0.30

## 0.0.29

### Patch Changes

- @mosetta/core@0.0.29
- @mosetta/di@0.0.29

## 0.0.28

### Patch Changes

- @mosetta/core@0.0.28
- @mosetta/di@0.0.28

## 0.0.27

### Patch Changes

- @mosetta/core@0.0.27
- @mosetta/di@0.0.27

## 0.0.26

### Patch Changes

- @mosetta/core@0.0.26
- @mosetta/di@0.0.26

## 0.0.25

### Patch Changes

- @mosetta/core@0.0.25
- @mosetta/di@0.0.25

## 0.0.24

### Patch Changes

- @mosetta/core@0.0.24
- @mosetta/di@0.0.24

## 0.0.23

### Patch Changes

- @mosetta/core@0.0.23
- @mosetta/di@0.0.23

## 0.0.22

### Patch Changes

- @mosetta/core@0.0.22
- @mosetta/di@0.0.22

## 0.0.21

### Patch Changes

- @mosetta/core@0.0.21
- @mosetta/di@0.0.21

## 0.0.20

### Patch Changes

- @mosetta/core@0.0.20
- @mosetta/di@0.0.20

## 0.0.19

### Patch Changes

- A block loaded outside the page's catalog — a tile palette's block previewed or placed in the editor — reads each package it imports from where that package's descriptor lies (another code source, or the host), not beside the block: a package its own source does not keep no longer fails to load.
  - @mosetta/core@0.0.19
  - @mosetta/di@0.0.19

## 0.0.18

### Patch Changes

- @mosetta/core@0.0.18
- @mosetta/di@0.0.18

## 0.0.17

### Patch Changes

- @mosetta/core@0.0.17
- @mosetta/di@0.0.17

## 0.0.16

### Patch Changes

- Draft blocks are looked at per tab and per page. A look is the tab's own: its rules ride the address
  (`?previewOverride=…`), the client router keeps them from page to page, and a button in the page's
  corner changes them; the key of a look lets its holder look at the site with any of its drafts. A
  page draft may take a block from a draft too (`overrides` on the page, `EditingSession.setPageOverrides`):
  its previews show it, its actions run the draft's server side, and the page is not published until
  the block is released. `mosetta push --draft` takes a `--note` (the last commit's subject by default).
  - @mosetta/core@0.0.16
  - @mosetta/di@0.0.16

## 0.0.15

### Patch Changes

- @mosetta/core@0.0.15
- @mosetta/di@0.0.15

## 0.0.14

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.14
  - @mosetta/di@0.0.14

## 0.0.13

### Patch Changes

- @mosetta/core@0.0.13
- @mosetta/di@0.0.13

## 0.0.12

### Patch Changes

- @mosetta/core@0.0.12
- @mosetta/di@0.0.12

## 0.0.11

### Patch Changes

- eea103d: A tile the page's catalog does not name — a block of a project's tile palette placed in the editor,
  loaded by the workbench's own page — is looked for beside the base it was asked from, then at the
  other tile hosts the page knows; its code loads from where its descriptor lies. A load that failed
  (asked where the tile does not lie) is tried again the next time it is asked for, instead of
  answering the same failure.
  - @mosetta/core@0.0.11
  - @mosetta/di@0.0.11

## 0.0.10

### Patch Changes

- @mosetta/core@0.0.10
- @mosetta/di@0.0.10

## 0.0.9

### Patch Changes

- An entity the page's catalog places with the host loads from the host, whoever imports it: a block
  of a project's tile palette — built over the platform's tiles — imports the platform's packages
  (`react/jsx-runtime`), and the browser looked for them beside the block, in the palette, where they
  are not. Only an id the catalog does not know is looked for beside its importer.
  - @mosetta/core@0.0.9
  - @mosetta/di@0.0.9

## 0.0.8

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.8
  - @mosetta/di@0.0.8

## 0.0.7

### Patch Changes

- One vocabulary: code is tiles, content is blueprints, running requests is the factory, and a tile and a
  blueprint made in the factory give a mosaic. A tile is a folder under `tiles/` (was `modules/`) whose
  files are its sides, each defined with `define<Side>Side` — `defineComponentSide`, `defineEditorSide`,
  `defineFallbackSide`, `defineRootComponentSide`, `defineServerSide`, `defineSsrSide` (were
  `define…Module`); `useTile` (was `useModule`), `markInternalTile`, `BlueprintRoot`,
  `BlueprintNodeRenderer`. `mosetta.json` names the tile `brand` (was `namespace`; a config that still
  says `namespace` is refused with the word to use). The store connectors' package is `@mosetta/stores`
  (was `@mosetta/provider`): `IStoreConnector`, `StoreConnectors`, `tileHostsOf`. The server's runner
  is the factory gate (`@mosetta/server/factoryGate`, was `/runner`). Nothing on the wire moves: tile
  ids keep `_ns_`, a build keeps `modules/<id>/`, stored JSON keeps its fields.
- Updated dependencies
  - @mosetta/core@0.0.7
  - @mosetta/di@0.0.7

## 0.0.6

### Patch Changes

- A site's code may come from several sources — the host's stores, a project's own distributions, another vendor's. A
  store of the registry names its source (`source`; none — the host's), and the runner reads every source's public and
  private catalogs into one: a namespace belongs to the first source holding it, a package to the first that has it
  (other bytes under its id are said, the first stands). Every entity is read from the source its catalog entry names —
  blocks, packages and singletons alike, by the runner, the site's renderer and the browser: the page envelope carries a
  `providers` table (key → base) and the catalog slice the key of each entity. The page no longer says where its code
  lives: the node's `provider` is gone. A server module runs only when a private catalog of the site names it; a site
  whose catalogs were never read runs none (503). A build into a target leaves what the target already holds: released
  library roots and published packages are not built again.
  - @mosetta/core@0.0.6
  - @mosetta/di@0.0.6

## 0.0.5

### Patch Changes

- @mosetta/core@0.0.5
- @mosetta/di@0.0.5

## 0.0.4

### Patch Changes

- @mosetta/core@0.0.4
- @mosetta/di@0.0.4

## 0.0.3

### Patch Changes

- @mosetta/core@0.0.3
- @mosetta/di@0.0.3

## 0.0.2

### Patch Changes

- @mosetta/core@0.0.2
- @mosetta/di@0.0.2
