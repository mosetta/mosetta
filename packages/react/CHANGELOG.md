# @mosetta/react

## 0.0.22

### Patch Changes

- Updated dependencies [7e99e44]
  - @mosetta/server-action@0.0.22
  - @mosetta/server@0.0.22
  - @mosetta/core@0.0.22
  - @mosetta/di@0.0.22
  - @mosetta/runtime@0.0.22

## 0.0.21

### Patch Changes

- Updated dependencies [5082ec7]
  - @mosetta/server@0.0.21
  - @mosetta/core@0.0.21
  - @mosetta/di@0.0.21
  - @mosetta/runtime@0.0.21
  - @mosetta/server-action@0.0.21

## 0.0.20

### Patch Changes

- Updated dependencies [1352a46]
  - @mosetta/server@0.0.20
  - @mosetta/core@0.0.20
  - @mosetta/di@0.0.20
  - @mosetta/runtime@0.0.20
  - @mosetta/server-action@0.0.20

## 0.0.19

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.19
  - @mosetta/server@0.0.19
  - @mosetta/server-action@0.0.19
  - @mosetta/core@0.0.19
  - @mosetta/di@0.0.19

## 0.0.18

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.18
  - @mosetta/core@0.0.18
  - @mosetta/di@0.0.18
  - @mosetta/runtime@0.0.18
  - @mosetta/server-action@0.0.18

## 0.0.17

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.17
  - @mosetta/core@0.0.17
  - @mosetta/di@0.0.17
  - @mosetta/runtime@0.0.17
  - @mosetta/server-action@0.0.17

## 0.0.16

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.16
  - @mosetta/runtime@0.0.16
  - @mosetta/server-action@0.0.16
  - @mosetta/core@0.0.16
  - @mosetta/di@0.0.16

## 0.0.15

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.15
  - @mosetta/core@0.0.15
  - @mosetta/di@0.0.15
  - @mosetta/runtime@0.0.15
  - @mosetta/server-action@0.0.15

## 0.0.14

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.14
  - @mosetta/server@0.0.14
  - @mosetta/di@0.0.14
  - @mosetta/runtime@0.0.14
  - @mosetta/server-action@0.0.14

## 0.0.13

### Patch Changes

- A server action learns the block it is called from: `block` — the page, the node, the tile and its
  settings as the page stores them — beside `input`, in `action` and in `authorize` (and as
  `BLOCK_TOKEN`). The browser only says which block on which page calls; the runner reads that block
  off the published page itself (a draft's, for the site's editors), so the settings are the site
  author's and can be trusted. `useServerAction` sends where the call comes from without the
  component doing anything.
- Updated dependencies
  - @mosetta/server-action@0.0.13
  - @mosetta/server@0.0.13
  - @mosetta/core@0.0.13
  - @mosetta/di@0.0.13
  - @mosetta/runtime@0.0.13

## 0.0.12

### Patch Changes

- `@mosetta/react` ships AUTHORING.md: what a tile is made of and the rules it lives by — sides,
  settings and their schema, children and slots, styling, the editor side, server actions with their
  access, inputs and secrets, and what a project's tile palette on a platform may hold. A catalog entry
  (`@mosetta/content`) may name the public base of its tile host, for a block of a host other than the
  site's primary.
  - @mosetta/server@0.0.12
  - @mosetta/core@0.0.12
  - @mosetta/di@0.0.12
  - @mosetta/runtime@0.0.12
  - @mosetta/server-action@0.0.12

## 0.0.11

### Patch Changes

- Updated dependencies [eea103d]
  - @mosetta/runtime@0.0.11
  - @mosetta/server@0.0.11
  - @mosetta/server-action@0.0.11
  - @mosetta/core@0.0.11
  - @mosetta/di@0.0.11

## 0.0.10

### Patch Changes

- @mosetta/core@0.0.10
- @mosetta/di@0.0.10
- @mosetta/runtime@0.0.10
- @mosetta/server@0.0.10
- @mosetta/server-action@0.0.10

## 0.0.9

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.9
  - @mosetta/server@0.0.9
  - @mosetta/server-action@0.0.9
  - @mosetta/core@0.0.9
  - @mosetta/di@0.0.9

## 0.0.8

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.8
  - @mosetta/server@0.0.8
  - @mosetta/server-action@0.0.8
  - @mosetta/di@0.0.8
  - @mosetta/runtime@0.0.8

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
  - @mosetta/server-action@0.0.7
  - @mosetta/runtime@0.0.7
  - @mosetta/core@0.0.7
  - @mosetta/server@0.0.7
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
- Updated dependencies
  - @mosetta/server@0.0.6
  - @mosetta/runtime@0.0.6
  - @mosetta/server-action@0.0.6
  - @mosetta/core@0.0.6
  - @mosetta/di@0.0.6

## 0.0.5

### Patch Changes

- Updated dependencies [92417dc]
  - @mosetta/server-action@0.0.5
  - @mosetta/server@0.0.5
  - @mosetta/core@0.0.5
  - @mosetta/di@0.0.5
  - @mosetta/runtime@0.0.5

## 0.0.4

### Patch Changes

- Updated dependencies [7577aa3]
- Updated dependencies [7577aa3]
  - @mosetta/server-action@0.0.4
  - @mosetta/server@0.0.4
  - @mosetta/core@0.0.4
  - @mosetta/di@0.0.4
  - @mosetta/runtime@0.0.4

## 0.0.3

### Patch Changes

- 842344f: A page's stylesheets — and its loader — are fetched with CORS whether they carry a hash or not, so the copy a browser
  keeps has the CDN's CORS headers and a later CORS read of the same file is answered from it.
- Updated dependencies [1330d5d]
- Updated dependencies [842344f]
  - @mosetta/server@0.0.3
  - @mosetta/server-action@0.0.3
  - @mosetta/core@0.0.3
  - @mosetta/di@0.0.3
  - @mosetta/runtime@0.0.3

## 0.0.2

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.2
  - @mosetta/core@0.0.2
  - @mosetta/di@0.0.2
  - @mosetta/runtime@0.0.2
  - @mosetta/server-action@0.0.2
