# @mosetta/build

## 0.0.61

### Patch Changes

- @mosetta/stores@0.0.61
- @mosetta/router@0.0.61
- @mosetta/runtime@0.0.61
- @mosetta/server@0.0.61
- @mosetta/server-action@0.0.61
- @mosetta/tar@0.0.61

## 0.0.58

### Patch Changes

- Trim frozen Layer 2 Author SDK surface (@mosetta/core 118->15, @mosetta/react 114->39, @mosetta/content/i18n 18->5), extract dedicated @mosetta/react/editor subpath (26 exports) for \*.editor.tsx facets, and enforce internal host seam import restrictions in build preflight.
  - @mosetta/router@0.0.58
  - @mosetta/runtime@0.0.58
  - @mosetta/server@0.0.58
  - @mosetta/server-action@0.0.58
  - @mosetta/stores@0.0.58
  - @mosetta/tar@0.0.58

## 0.0.57

### Patch Changes

- @mosetta/router@0.0.57
- @mosetta/runtime@0.0.57
- @mosetta/server@0.0.57
- @mosetta/server-action@0.0.57
- @mosetta/stores@0.0.57
- @mosetta/tar@0.0.57

## 0.0.56

### Patch Changes

- Strict build/dev preflight & push schema diff (PM-0033), declarative settings migrations with mass palette upgrade & safe batch rollback (PM-0003), and bidirectional media sync in `mosetta content push/pull` (PM-0005).
- Updated dependencies
  - @mosetta/server-action@0.0.56
  - @mosetta/server@0.0.56
  - @mosetta/router@0.0.56
  - @mosetta/runtime@0.0.56
  - @mosetta/stores@0.0.56
  - @mosetta/tar@0.0.56

## 0.0.55

### Patch Changes

- Add declarative `capabilities` and `optionalCapabilities` (`'block.settings' | 'content.read' | 'host.outbound'`) on `@DiServerAction` and `@DiServerStreamAction`, emit them into palette manifests at `mosetta build` with build-time parity verification against `ServerActionToken.blockContext`, remove `scope` from `useServerAction` / `useServerActionCall` in favor of automatic page-wide query deduplication, skip `BlockReader` / `siteManifestFor` unless `'block.settings'` is declared, and replace hardcoded action allowlists in `hostExecution.ts` with declarative capability evaluation and `capabilityPolicy`.
- Updated dependencies
  - @mosetta/server-action@0.0.55
  - @mosetta/server@0.0.55
  - @mosetta/stores@0.0.55
  - @mosetta/router@0.0.55
  - @mosetta/runtime@0.0.55
  - @mosetta/tar@0.0.55

## 0.0.54

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.54
  - @mosetta/stores@0.0.54
  - @mosetta/router@0.0.54
  - @mosetta/runtime@0.0.54
  - @mosetta/server-action@0.0.54
  - @mosetta/tar@0.0.54

## 0.0.53

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.53
  - @mosetta/server-action@0.0.53
  - @mosetta/stores@0.0.53
  - @mosetta/router@0.0.53
  - @mosetta/runtime@0.0.53
  - @mosetta/tar@0.0.53

## 0.0.52

### Patch Changes

- @mosetta/router@0.0.52
- @mosetta/runtime@0.0.52
- @mosetta/server@0.0.52
- @mosetta/server-action@0.0.52
- @mosetta/stores@0.0.52
- @mosetta/tar@0.0.52

## 0.0.45

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.45
  - @mosetta/server@0.0.45
  - @mosetta/router@0.0.45
  - @mosetta/runtime@0.0.45
  - @mosetta/tar@0.0.45

## 0.0.43

### Patch Changes

- @mosetta/server-action@0.0.43
- @mosetta/server@0.0.43
- @mosetta/router@0.0.43
- @mosetta/runtime@0.0.43
- @mosetta/tar@0.0.43

## 0.0.42

### Patch Changes

- @mosetta/server-action@0.0.42
- @mosetta/server@0.0.42
- @mosetta/router@0.0.42
- @mosetta/runtime@0.0.42
- @mosetta/tar@0.0.42

## 0.0.41

### Patch Changes

- Add per-build `SnapshotFileSystem` memoization over the `FileSystem` port (~2x faster cold builds on large multi-tile palettes with shared barrels, zero stale cache across `dev` rebuilds).
  - @mosetta/router@0.0.41
  - @mosetta/runtime@0.0.41
  - @mosetta/server@0.0.41
  - @mosetta/server-action@0.0.41
  - @mosetta/tar@0.0.41

## 0.0.40

### Patch Changes

- Shift SourceMap v3 VLQ columns after dynamic `import()` AST rewrites for exact minified column accuracy, parallelize native esbuild compilation phases deterministically (tiles, BFS dependency waves, shared CSS, server monoliths, SSR), and stabilize default SSR sourcemap virtual paths.
  - @mosetta/router@0.0.40
  - @mosetta/runtime@0.0.40
  - @mosetta/server@0.0.40
  - @mosetta/server-action@0.0.40
  - @mosetta/tar@0.0.40

## 0.0.39

### Patch Changes

- Replace Rollup and SystemJS with a unified esbuild build pipeline, passive factory artifacts (`globalThis.__mosetta__`), unified `@mosetta/runtime/loader` with native browser SRI, and AST-rewritten lazy dynamic `import()` (`__meta.import()` and `lazyDependencies`).
- Updated dependencies
  - @mosetta/runtime@0.0.39
  - @mosetta/server@0.0.39
  - @mosetta/server-action@0.0.39
  - @mosetta/router@0.0.39
  - @mosetta/tar@0.0.39

## 0.0.38

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.38
  - @mosetta/router@0.0.38
  - @mosetta/runtime@0.0.38
  - @mosetta/server-action@0.0.38
  - @mosetta/tar@0.0.38

## 0.0.37

### Patch Changes

- @mosetta/router@0.0.37
- @mosetta/runtime@0.0.37
- @mosetta/server@0.0.37
- @mosetta/server-action@0.0.37
- @mosetta/tar@0.0.37

## 0.0.36

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.36
  - @mosetta/runtime@0.0.36
  - @mosetta/server@0.0.36
  - @mosetta/router@0.0.36
  - @mosetta/tar@0.0.36

## 0.0.35

- Compile the identity, scoped content and private service contracts into distribution metadata.
- Keep icon and workbench capability declarations with the published palette.

## 0.0.34

### Patch Changes

- The parts a palette plays in a workbench — its assistant, dictation — are the palette's own: `workbench` in `mosetta.json` (`{ "assistant": "<tile>.<action>", "transcribe": "<tile>.<action>" }`), carried by the palette's catalog entry, whichever way a site connects the palette. `service` is the grant alone; any other key in it is refused.
- Updated dependencies
  - @mosetta/server@0.0.34
  - @mosetta/router@0.0.34
  - @mosetta/runtime@0.0.34
  - @mosetta/server-action@0.0.34
  - @mosetta/tar@0.0.34

## 0.0.33

### Patch Changes

- A service may be granted a site's own code: each call then comes with a key to the site's palette alone, taken back once it is answered (the site a call works for names it: `SITE_TOKEN.code`). A token may have a scope; one with a scope opens its palette's code at the API and nothing else. A service may also be granted the site's icon and the person's own repositories, and play one more part in a workbench — dictation. A host may name services every site of its takes; it connects them, and moves them to the newest version offered, as an editor opens the workbench.
- Updated dependencies
  - @mosetta/server-action@0.0.33
  - @mosetta/server@0.0.33
  - @mosetta/router@0.0.33
  - @mosetta/runtime@0.0.33
  - @mosetta/tar@0.0.33

## 0.0.32

### Patch Changes

- A palette can offer itself as a service in its mosetta.json (`service: { grant, workbench }`): what it asks to call on a site that takes it, and the part it plays in that site's workbench (the assistant: which of its actions a turn of the conversation is). The site that publishes it lists it among its offers; a site that takes it keeps the part from the offer, takes the palette's blocks (its public code only), and declares where its services are (host capability `services`).
- Updated dependencies
  - @mosetta/server@0.0.32
  - @mosetta/router@0.0.32
  - @mosetta/runtime@0.0.32
  - @mosetta/server-action@0.0.32
  - @mosetta/tar@0.0.32

## 0.0.31

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.31
  - @mosetta/server@0.0.31
  - @mosetta/router@0.0.31
  - @mosetta/runtime@0.0.31
  - @mosetta/tar@0.0.31

## 0.0.30

### Patch Changes

- @mosetta/server@0.0.30
- @mosetta/router@0.0.30
- @mosetta/runtime@0.0.30
- @mosetta/server-action@0.0.30
- @mosetta/tar@0.0.30

## 0.0.29

### Patch Changes

- @mosetta/router@0.0.29
- @mosetta/runtime@0.0.29
- @mosetta/server@0.0.29
- @mosetta/server-action@0.0.29
- @mosetta/tar@0.0.29

## 0.0.28

### Patch Changes

- Updated dependencies [81174bd]
- Updated dependencies [d63601e]
- Updated dependencies [b88a5d8]
  - @mosetta/server-action@0.0.28
  - @mosetta/server@0.0.28
  - @mosetta/router@0.0.28
  - @mosetta/runtime@0.0.28
  - @mosetta/tar@0.0.28

## 0.0.27

### Patch Changes

- Updated dependencies [53659dc]
  - @mosetta/server-action@0.0.27
  - @mosetta/server@0.0.27
  - @mosetta/router@0.0.27
  - @mosetta/runtime@0.0.27
  - @mosetta/tar@0.0.27

## 0.0.26

### Patch Changes

- f8f342b: An action at an address of the site: a JSON API at a route of its own, without a handler.

  - `@mosetta/content`: an address may be bound to an action (`endpoint: { kind: 'action', action }`).
  - `@mosetta/server`: such an address calls the action as at its own route — the body its input, a GET's query its input.
  - `@mosetta/server-action`: an action offers itself at an address (`address: { route }` beside its description).
  - `@mosetta/build`: the catalog keeps every action of a module, with what it offers.
  - `@mosetta/cloudflare`: a changing request a browser sent from another site vouches for nobody by its cookie outside the editing surfaces — it goes on as a visitor's.

- Updated dependencies [f8f342b]
  - @mosetta/server-action@0.0.26
  - @mosetta/server@0.0.26
  - @mosetta/router@0.0.26
  - @mosetta/runtime@0.0.26
  - @mosetta/tar@0.0.26

## 0.0.25

### Patch Changes

- Updated dependencies [794d26a]
  - @mosetta/server-action@0.0.25
  - @mosetta/server@0.0.25
  - @mosetta/router@0.0.25
  - @mosetta/runtime@0.0.25
  - @mosetta/tar@0.0.25

## 0.0.24

### Patch Changes

- Updated dependencies [ba3d567]
  - @mosetta/server@0.0.24
  - @mosetta/router@0.0.24
  - @mosetta/runtime@0.0.24
  - @mosetta/server-action@0.0.24
  - @mosetta/tar@0.0.24

## 0.0.23

### Patch Changes

- d5114f4: An assistant's connector is an ordinary handler, and an address has settings like a block.

  - `@mosetta/server-action`: `@mosetta/server-action/mcp` — `serveMcp` (the protocol from a handler) and `siteActionTools` (a server whose tools are the site's actions, each called with an ordinary request carrying the caller's own key); a handler declares the settings of its addresses (`settings` beside its description).
  - `@mosetta/build`: what a server module offers (its tools, its handlers with their settings) is written into its private descriptor at build.
  - `@mosetta/server`: the site lists what its modules offer for anybody (`GET /api/server-action/`), from the catalog; the runner no longer speaks MCP itself and no longer asks modules on the fly; actions and handlers fetch their own site through the zone's front door.
  - `@mosetta/content`: an address is a handler of its root's server module, its root's settings the address's.
  - `@mosetta/cloudflare`: the site's own OAuth key reaches its code (a handler calls the site's actions with it); the platform's token still does not.
  - `@mosetta/react`: an editor side may give `Endpoint` beside `Component` — the form of an address's settings, mounted with `placement: 'endpoint'` (`useEditorEndpoint` names the handler).

- Updated dependencies [d5114f4]
  - @mosetta/server-action@0.0.23
  - @mosetta/server@0.0.23
  - @mosetta/router@0.0.23
  - @mosetta/runtime@0.0.23
  - @mosetta/tar@0.0.23

## 0.0.22

### Patch Changes

- Updated dependencies [7e99e44]
  - @mosetta/server-action@0.0.22
  - @mosetta/server@0.0.22
  - @mosetta/router@0.0.22
  - @mosetta/runtime@0.0.22
  - @mosetta/tar@0.0.22

## 0.0.21

### Patch Changes

- Updated dependencies [5082ec7]
  - @mosetta/server@0.0.21
  - @mosetta/router@0.0.21
  - @mosetta/runtime@0.0.21
  - @mosetta/server-action@0.0.21
  - @mosetta/tar@0.0.21

## 0.0.20

### Patch Changes

- Updated dependencies [1352a46]
  - @mosetta/server@0.0.20
  - @mosetta/router@0.0.20
  - @mosetta/runtime@0.0.20
  - @mosetta/server-action@0.0.20
  - @mosetta/tar@0.0.20

## 0.0.19

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.19
  - @mosetta/server@0.0.19
  - @mosetta/server-action@0.0.19
  - @mosetta/router@0.0.19
  - @mosetta/tar@0.0.19

## 0.0.18

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.18
  - @mosetta/router@0.0.18
  - @mosetta/runtime@0.0.18
  - @mosetta/server-action@0.0.18
  - @mosetta/tar@0.0.18

## 0.0.17

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.17
  - @mosetta/router@0.0.17
  - @mosetta/runtime@0.0.17
  - @mosetta/server-action@0.0.17
  - @mosetta/tar@0.0.17

## 0.0.16

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.16
  - @mosetta/runtime@0.0.16
  - @mosetta/server-action@0.0.16
  - @mosetta/router@0.0.16
  - @mosetta/tar@0.0.16

## 0.0.15

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.15
  - @mosetta/router@0.0.15
  - @mosetta/runtime@0.0.15
  - @mosetta/server-action@0.0.15
  - @mosetta/tar@0.0.15

## 0.0.14

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.14
  - @mosetta/runtime@0.0.14
  - @mosetta/server-action@0.0.14
  - @mosetta/router@0.0.14
  - @mosetta/tar@0.0.14

## 0.0.13

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.13
  - @mosetta/server@0.0.13
  - @mosetta/router@0.0.13
  - @mosetta/runtime@0.0.13
  - @mosetta/tar@0.0.13

## 0.0.12

### Patch Changes

- @mosetta/server@0.0.12
- @mosetta/router@0.0.12
- @mosetta/runtime@0.0.12
- @mosetta/server-action@0.0.12
- @mosetta/tar@0.0.12

## 0.0.11

### Patch Changes

- Updated dependencies [eea103d]
  - @mosetta/runtime@0.0.11
  - @mosetta/server@0.0.11
  - @mosetta/server-action@0.0.11
  - @mosetta/router@0.0.11
  - @mosetta/tar@0.0.11

## 0.0.10

### Patch Changes

- 95b93d5: The build's node host is an entry of the build: `@mosetta/build/node` gives the real file system,
  the framework's files resolved from the installed build, and `buildDirectory(root, …)` — the build
  of a palette that lies on disk with its dependencies installed, by the build installed for it. The
  CLI builds with it, and so does a platform's build container: a palette is built by the framework
  version its lock names. `systemjs`, whose files the build mixes into a page, is a dependency of the
  build now, not of the CLI.
  - @mosetta/router@0.0.10
  - @mosetta/runtime@0.0.10
  - @mosetta/server@0.0.10
  - @mosetta/server-action@0.0.10
  - @mosetta/tar@0.0.10

## 0.0.9

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.9
  - @mosetta/server@0.0.9
  - @mosetta/server-action@0.0.9
  - @mosetta/router@0.0.9
  - @mosetta/tar@0.0.9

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
- Updated dependencies
  - @mosetta/server@0.0.8
  - @mosetta/server-action@0.0.8
  - @mosetta/runtime@0.0.8
  - @mosetta/router@0.0.8
  - @mosetta/tar@0.0.8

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
  - @mosetta/server@0.0.7
  - @mosetta/router@0.0.7
  - @mosetta/tar@0.0.7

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
  - @mosetta/router@0.0.6
  - @mosetta/server-action@0.0.6
  - @mosetta/tar@0.0.6

## 0.0.5

### Patch Changes

- 92417dc: Who may call a server action is the action's to say: every action has an `authorize` (abstract — an action without it
  does not compile), run after the input is validated and before the action; refused, the call is a 401 when nobody is
  vouched for and a 403 otherwise. It decides by the input, the request and the caller — what the host vouches for, in
  the host's own words: the framework passes the identity header's JSON object through whole and knows no roles. The
  mosetta platform says `{ via, login, email?, roles? }` (`roles: ['editor']` for the site's editors, on server actions);
  `mosetta dev` vouches for the developer at the machine as an editor. `<name>.public.ts` and the runner's check of it
  are gone: the platform's gate no longer decides for actions, and only keeps a visitor's calls within bounds.
- Updated dependencies [92417dc]
  - @mosetta/server-action@0.0.5
  - @mosetta/server@0.0.5
  - @mosetta/router@0.0.5
  - @mosetta/runtime@0.0.5
  - @mosetta/tar@0.0.5

## 0.0.4

### Patch Changes

- 7577aa3: A server module named `<name>.public.ts` answers visitors of the site, not only its editors: it is built, named and
  called like any server module, and its private descriptor says `public`. A host lets a non-editor's call on as a
  visitor's — with no identity, limited per site, module and address, a form's size at most — and the runner answers it
  from a public module only. Opening or closing a module under a version already released is refused.
- Updated dependencies [7577aa3]
- Updated dependencies [7577aa3]
  - @mosetta/server-action@0.0.4
  - @mosetta/server@0.0.4
  - @mosetta/router@0.0.4
  - @mosetta/runtime@0.0.4
  - @mosetta/tar@0.0.4

## 0.0.3

### Patch Changes

- 1330d5d: Code is published THROUGH a platform: `mosetta push` describes the build (both catalogs, every file with its SHA-256,
  the commit it comes from), asks the platform's API for a plan and sends the files it asks for — no store key on the
  publisher's side. The release rules check a fresh module's bytes against the catalog entry that vouches for them, on
  either path. A runner can grant stores to server actions only (found by name), never read for its own modules — how
  the platform's API writes code stores whose keys stay with its host; the host names the publish target in a header of
  its own, beside the caller's identity.
- 886c43a: The release rules live in `@mosetta/build/release`, portable, for every publisher: `mosetta deploy` runs them against a
  provider registry, a platform can run them on its side. A release writes each catalog over exactly the copy it planned
  from and a module file only where none is, so two deploys into one store at once can no longer drop each other's
  entries — the one overtaken plans again. A provider write takes a condition (`ifMatch`, `ifNoneMatch: '*'`), answered
  412 when someone else got there first.
- Updated dependencies [1330d5d]
- Updated dependencies [842344f]
  - @mosetta/server@0.0.3
  - @mosetta/server-action@0.0.3
  - @mosetta/router@0.0.3
  - @mosetta/runtime@0.0.3
  - @mosetta/tar@0.0.3

## 0.0.2

### Patch Changes

- The first versioned release. A deployed version never changes, and the stores keep every version
  deployed. A page runs one copy of each framework package — the newest its blocks were built with,
  or the version its root pins; the Framework distribution's updater lifts a page to its framework.
- Updated dependencies
  - @mosetta/server@0.0.2
  - @mosetta/router@0.0.2
  - @mosetta/runtime@0.0.2
  - @mosetta/server-action@0.0.2
  - @mosetta/tar@0.0.2
