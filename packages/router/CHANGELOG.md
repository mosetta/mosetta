# @mosetta/router

## 0.0.61

### Patch Changes

- @mosetta/core@0.0.61

## 0.0.58

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.58

## 0.0.57

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.57

## 0.0.56

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.56

## 0.0.55

### Patch Changes

- @mosetta/core@0.0.55

## 0.0.54

### Patch Changes

- @mosetta/core@0.0.54

## 0.0.53

### Patch Changes

- @mosetta/core@0.0.53

## 0.0.52

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.52

## 0.0.45

### Patch Changes

- @mosetta/core@0.0.45

## 0.0.43

## 0.0.42

## 0.0.41

## 0.0.40

## 0.0.39

## 0.0.38

## 0.0.37

## 0.0.36

## 0.0.35

- Align framework dependencies with the identity and scoped content release.

## 0.0.34

## 0.0.33

## 0.0.32

## 0.0.31

### Patch Changes

- An action can answer with a stream of events (`ServerStreamAction`, `ServerActionStreamToken`; in a block `useServerActionStream`, elsewhere `streamServerAction`): events as they come, the end or the error last, and the action told when its reader goes away.

  Every action knows the site it works for (`SITE_TOKEN`): the site's address, and a short key there for the person the host vouched for — so its code calls the site's other actions as that person. The connector for assistants takes the site and the key from it.

  A palette can be taken by another site as a service: its blocks render at the site that took it, its server runs at the site that publishes it. The hosts connect by a handshake the publisher's own code decides, forward each call with the connection's key and a delegation for the person limited to what the site granted, and carry the block the call comes from.

## 0.0.30

## 0.0.29

## 0.0.28

## 0.0.27

## 0.0.26

## 0.0.25

## 0.0.24

## 0.0.23

## 0.0.22

## 0.0.21

## 0.0.20

## 0.0.19

## 0.0.18

## 0.0.17

## 0.0.16

## 0.0.15

## 0.0.14

## 0.0.13

## 0.0.12

## 0.0.11

## 0.0.10

## 0.0.9

## 0.0.8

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

## 0.0.5

## 0.0.4

## 0.0.3

## 0.0.2
