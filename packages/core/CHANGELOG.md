# @mosetta/core

## 0.0.61

## 0.0.58

### Patch Changes

- Trim frozen Layer 2 Author SDK surface (@mosetta/core 118->15, @mosetta/react 114->39, @mosetta/content/i18n 18->5), extract dedicated @mosetta/react/editor subpath (26 exports) for \*.editor.tsx facets, and enforce internal host seam import restrictions in build preflight.

## 0.0.57

### Patch Changes

- Freeze Layer 2 Author SDK entrypoints with `.api.txt` snapshots and build preflight guards (PM-0031), add portable mark-and-sweep operator GC with `POST /v1/operator/gc` and `mosetta operator gc` (PM-0035), and unify 3-adapter contract parity verification (PM-0032).

## 0.0.56

### Patch Changes

- Strict build/dev preflight & push schema diff (PM-0033), declarative settings migrations with mass palette upgrade & safe batch rollback (PM-0003), and bidirectional media sync in `mosetta content push/pull` (PM-0005).

## 0.0.55

## 0.0.54

## 0.0.53

## 0.0.52

### Patch Changes

- Stage auth allowlist, end-to-end traceId propagation, hybrid source map stack symbolication, external ServerAction and SSR diagnostics with `mosetta logs`, and read-only `mosetta doctor --env`.

## 0.0.45

## 0.0.43

## 0.0.42

## 0.0.41

## 0.0.40

## 0.0.39

## 0.0.38

## 0.0.37

## 0.0.36

### Patch Changes

- Align identity and server-action runtime updates for the 0.0.36 framework release.

## 0.0.35

- Align framework dependencies with the identity and scoped content release.

## 0.0.34

## 0.0.33

## 0.0.32

## 0.0.31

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

### Patch Changes

- Drafts and looks with draft blocks. A tile palette's build can be a DRAFT — `mosetta push --draft`:
  no version spent, the site unchanged, the palette keeps its last ten. Any page of the site opened
  with `?previewOverride=<brand>.<block>:<draft>` shows that block from the draft, whatever version
  the page names, its server side included — for the site's editors, or anybody with a shared link;
  `<brand>:<draft>` overrides every block of it. The runner lays the blocks asked for over the
  palette for that request only (a tile host may now be merged with an OVERLAY over another), and the
  site leads them to their draft where it aligns every page.

## 0.0.13

## 0.0.12

## 0.0.11

## 0.0.10

## 0.0.9

## 0.0.8

### Patch Changes

- A project's own tile palette. The registry keeps the palettes a project's site takes tiles from;
  the factory reads each one's tile host after the platform's, and takes a tile of a host other than
  the primary only with its integrity. The rule a site's tile hosts merge by lives in
  `@mosetta/core` (`mergeTileHosts`), so the editor offers the blocks of every tile host of the site
  by the same rule (`TILE_HOSTS_TOKEN` in `@mosetta/server-action`). The platform's API publishes
  into `palettes/<brand>` for the members of the project of that namespace, with the palette's stores
  granted to that one request. `mosetta build --released <descriptor>` leaves out what a platform
  already holds; `checkPaletteBuild` says what a palette may hold. The CLI's and the build's output
  speaks the vocabulary: tile palettes, tiles, package tiles.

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

## 0.0.5

## 0.0.4

## 0.0.3

## 0.0.2
