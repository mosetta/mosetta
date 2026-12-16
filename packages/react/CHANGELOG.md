# @mosetta/react

## 0.0.61

### Patch Changes

- @mosetta/core@0.0.61
- @mosetta/di@0.0.61
- @mosetta/runtime@0.0.61
- @mosetta/server@0.0.61
- @mosetta/server-action@0.0.61
- @mosetta/telemetry-core@0.0.2

## 0.0.58

### Patch Changes

- Trim frozen Layer 2 Author SDK surface (@mosetta/core 118->15, @mosetta/react 114->39, @mosetta/content/i18n 18->5), extract dedicated @mosetta/react/editor subpath (26 exports) for \*.editor.tsx facets, and enforce internal host seam import restrictions in build preflight.
- Updated dependencies
  - @mosetta/core@0.0.58
  - @mosetta/runtime@0.0.58
  - @mosetta/server@0.0.58
  - @mosetta/server-action@0.0.58
  - @mosetta/telemetry@0.0.12
  - @mosetta/di@0.0.58

## 0.0.57

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.57
  - @mosetta/runtime@0.0.57
  - @mosetta/server@0.0.57
  - @mosetta/server-action@0.0.57
  - @mosetta/telemetry@0.0.11
  - @mosetta/di@0.0.57

## 0.0.56

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.56
  - @mosetta/core@0.0.56
  - @mosetta/server@0.0.56
  - @mosetta/runtime@0.0.56
  - @mosetta/telemetry@0.0.10
  - @mosetta/di@0.0.56

## 0.0.55

### Patch Changes

- Add declarative `capabilities` and `optionalCapabilities` (`'block.settings' | 'content.read' | 'host.outbound'`) on `@DiServerAction` and `@DiServerStreamAction`, emit them into palette manifests at `mosetta build` with build-time parity verification against `ServerActionToken.blockContext`, remove `scope` from `useServerAction` / `useServerActionCall` in favor of automatic page-wide query deduplication, skip `BlockReader` / `siteManifestFor` unless `'block.settings'` is declared, and replace hardcoded action allowlists in `hostExecution.ts` with declarative capability evaluation and `capabilityPolicy`.
- Updated dependencies
  - @mosetta/server-action@0.0.55
  - @mosetta/server@0.0.55
  - @mosetta/core@0.0.55
  - @mosetta/di@0.0.55
  - @mosetta/runtime@0.0.55
  - @mosetta/telemetry@0.0.9

## 0.0.54

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.54
  - @mosetta/core@0.0.54
  - @mosetta/di@0.0.54
  - @mosetta/runtime@0.0.54
  - @mosetta/server-action@0.0.54
  - @mosetta/telemetry@0.0.8

## 0.0.53

### Patch Changes

- Accelerate Workbench Home and host with O(1) batched SQL read authorization, page-scoped ServerAction deduplication, bundled Home memory endpoint, and workerd-safe in-flight coalescing.
- Updated dependencies
  - @mosetta/server@0.0.53
  - @mosetta/server-action@0.0.53
  - @mosetta/core@0.0.53
  - @mosetta/di@0.0.53
  - @mosetta/runtime@0.0.53
  - @mosetta/telemetry@0.0.7

## 0.0.52

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.52
  - @mosetta/telemetry@0.0.6
  - @mosetta/runtime@0.0.52
  - @mosetta/server@0.0.52
  - @mosetta/server-action@0.0.52
  - @mosetta/di@0.0.52

## 0.0.45

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.45
  - @mosetta/server@0.0.45
  - @mosetta/core@0.0.45
  - @mosetta/di@0.0.45
  - @mosetta/runtime@0.0.45
  - @mosetta/telemetry@0.0.3

## 0.0.43

### Patch Changes

- @mosetta/server-action@0.0.43
- @mosetta/server@0.0.43
- @mosetta/core@0.0.43
- @mosetta/di@0.0.43
- @mosetta/runtime@0.0.43

## 0.0.42

### Patch Changes

- @mosetta/server-action@0.0.42
- @mosetta/server@0.0.42
- @mosetta/core@0.0.42
- @mosetta/di@0.0.42
- @mosetta/runtime@0.0.42

## 0.0.41

### Patch Changes

- @mosetta/core@0.0.41
- @mosetta/di@0.0.41
- @mosetta/runtime@0.0.41
- @mosetta/server@0.0.41
- @mosetta/server-action@0.0.41

## 0.0.40

### Patch Changes

- @mosetta/core@0.0.40
- @mosetta/di@0.0.40
- @mosetta/runtime@0.0.40
- @mosetta/server@0.0.40
- @mosetta/server-action@0.0.40

## 0.0.39

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.39
  - @mosetta/server@0.0.39
  - @mosetta/server-action@0.0.39
  - @mosetta/core@0.0.39
  - @mosetta/di@0.0.39

## 0.0.38

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.38
  - @mosetta/core@0.0.38
  - @mosetta/di@0.0.38
  - @mosetta/runtime@0.0.38
  - @mosetta/server-action@0.0.38

## 0.0.37

### Patch Changes

- @mosetta/core@0.0.37
- @mosetta/di@0.0.37
- @mosetta/runtime@0.0.37
- @mosetta/server@0.0.37
- @mosetta/server-action@0.0.37

## 0.0.36

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.36
  - @mosetta/server-action@0.0.36
  - @mosetta/di@0.0.36
  - @mosetta/runtime@0.0.36
  - @mosetta/server@0.0.36

## 0.0.35

- Align framework dependencies with the identity and scoped content release.

## 0.0.34

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.34
  - @mosetta/core@0.0.34
  - @mosetta/di@0.0.34
  - @mosetta/runtime@0.0.34
  - @mosetta/server-action@0.0.34

## 0.0.33

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.33
  - @mosetta/server@0.0.33
  - @mosetta/core@0.0.33
  - @mosetta/di@0.0.33
  - @mosetta/runtime@0.0.33

## 0.0.32

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.32
  - @mosetta/core@0.0.32
  - @mosetta/di@0.0.32
  - @mosetta/runtime@0.0.32
  - @mosetta/server-action@0.0.32

## 0.0.31

### Patch Changes

- An action can answer with a stream of events (`ServerStreamAction`, `ServerActionStreamToken`; in a block `useServerActionStream`, elsewhere `streamServerAction`): events as they come, the end or the error last, and the action told when its reader goes away.

  Every action knows the site it works for (`SITE_TOKEN`): the site's address, and a short key there for the person the host vouched for — so its code calls the site's other actions as that person. The connector for assistants takes the site and the key from it.

  A palette can be taken by another site as a service: its blocks render at the site that took it, its server runs at the site that publishes it. The hosts connect by a handshake the publisher's own code decides, forward each call with the connection's key and a delegation for the person limited to what the site granted, and carry the block the call comes from.

- Updated dependencies
  - @mosetta/server-action@0.0.31
  - @mosetta/server@0.0.31
  - @mosetta/core@0.0.31
  - @mosetta/di@0.0.31
  - @mosetta/runtime@0.0.31

## 0.0.30

### Patch Changes

- @mosetta/server@0.0.30
- @mosetta/core@0.0.30
- @mosetta/di@0.0.30
- @mosetta/runtime@0.0.30
- @mosetta/server-action@0.0.30

## 0.0.29

### Patch Changes

- @mosetta/core@0.0.29
- @mosetta/di@0.0.29
- @mosetta/runtime@0.0.29
- @mosetta/server@0.0.29
- @mosetta/server-action@0.0.29

## 0.0.28

### Patch Changes

- 81174bd: `useServerActionCall(token)` — an action called and awaited where the next step needs its answer (a wizard's step, several calls in a row): `const ask = useServerActionCall(token); const answer = await ask(input)`. A refusal is thrown as `ServerActionCallError` with the server's code; a call that succeeds invalidates the token's tags as a mutation does. The data manager gains `call()` for it — one request, no cache entry, never aborted.
- Updated dependencies [81174bd]
- Updated dependencies [d63601e]
- Updated dependencies [b88a5d8]
  - @mosetta/server-action@0.0.28
  - @mosetta/server@0.0.28
  - @mosetta/core@0.0.28
  - @mosetta/di@0.0.28
  - @mosetta/runtime@0.0.28

## 0.0.27

### Patch Changes

- Updated dependencies [53659dc]
  - @mosetta/server-action@0.0.27
  - @mosetta/server@0.0.27
  - @mosetta/core@0.0.27
  - @mosetta/di@0.0.27
  - @mosetta/runtime@0.0.27

## 0.0.26

### Patch Changes

- Updated dependencies [f8f342b]
  - @mosetta/server-action@0.0.26
  - @mosetta/server@0.0.26
  - @mosetta/core@0.0.26
  - @mosetta/di@0.0.26
  - @mosetta/runtime@0.0.26

## 0.0.25

### Patch Changes

- 794d26a: A handler says what its editors call it (`title` beside its description); an editor side's `Endpoint` form learns the address it is set for (`useEditorEndpoint()` — the handler and the address's URL).
- Updated dependencies [794d26a]
  - @mosetta/server-action@0.0.25
  - @mosetta/server@0.0.25
  - @mosetta/core@0.0.25
  - @mosetta/di@0.0.25
  - @mosetta/runtime@0.0.25

## 0.0.24

### Patch Changes

- Updated dependencies [ba3d567]
  - @mosetta/server@0.0.24
  - @mosetta/core@0.0.24
  - @mosetta/di@0.0.24
  - @mosetta/runtime@0.0.24
  - @mosetta/server-action@0.0.24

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
  - @mosetta/core@0.0.23
  - @mosetta/di@0.0.23
  - @mosetta/runtime@0.0.23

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
