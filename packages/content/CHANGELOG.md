# @mosetta/content

## 0.0.61

### Patch Changes

- @mosetta/core@0.0.61
- @mosetta/di@0.0.61
- @mosetta/stores@0.0.61
- @mosetta/server-action@0.0.61

## 0.0.58

### Patch Changes

- Trim frozen Layer 2 Author SDK surface (@mosetta/core 118->15, @mosetta/react 114->39, @mosetta/content/i18n 18->5), extract dedicated @mosetta/react/editor subpath (26 exports) for \*.editor.tsx facets, and enforce internal host seam import restrictions in build preflight.
- Updated dependencies
  - @mosetta/core@0.0.58
  - @mosetta/server-action@0.0.58
  - @mosetta/stores@0.0.58
  - @mosetta/di@0.0.58

## 0.0.57

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.57
  - @mosetta/server-action@0.0.57
  - @mosetta/stores@0.0.57
  - @mosetta/di@0.0.57

## 0.0.56

### Patch Changes

- Strict build/dev preflight & push schema diff (PM-0033), declarative settings migrations with mass palette upgrade & safe batch rollback (PM-0003), and bidirectional media sync in `mosetta content push/pull` (PM-0005).
- Updated dependencies
  - @mosetta/server-action@0.0.56
  - @mosetta/core@0.0.56
  - @mosetta/stores@0.0.56
  - @mosetta/di@0.0.56

## 0.0.55

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.55
  - @mosetta/core@0.0.55
  - @mosetta/di@0.0.55
  - @mosetta/stores@0.0.55

## 0.0.54

### Patch Changes

- @mosetta/core@0.0.54
- @mosetta/di@0.0.54
- @mosetta/stores@0.0.54
- @mosetta/server-action@0.0.54

## 0.0.53

### Patch Changes

- Accelerate Workbench Home and host with O(1) batched SQL read authorization, page-scoped ServerAction deduplication, bundled Home memory endpoint, and workerd-safe in-flight coalescing.
- Updated dependencies
  - @mosetta/server-action@0.0.53
  - @mosetta/core@0.0.53
  - @mosetta/di@0.0.53
  - @mosetta/stores@0.0.53

## 0.0.52

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.52
  - @mosetta/server-action@0.0.52
  - @mosetta/stores@0.0.52
  - @mosetta/di@0.0.52

## 0.0.45

### Patch Changes

- Resolve preview content through canonical tile references and published capabilities. Update server actions and store listing for project-scoped code stores.
- Updated dependencies
  - @mosetta/server-action@0.0.45
  - @mosetta/stores@0.0.45
  - @mosetta/core@0.0.45
  - @mosetta/di@0.0.45

## 0.0.43

### Patch Changes

- @mosetta/server-action@0.0.43
- @mosetta/core@0.0.43
- @mosetta/di@0.0.43
- @mosetta/stores@0.0.43

## 0.0.42

### Patch Changes

- @mosetta/server-action@0.0.42
- @mosetta/core@0.0.42
- @mosetta/di@0.0.42
- @mosetta/stores@0.0.42

## 0.0.41

### Patch Changes

- @mosetta/core@0.0.41
- @mosetta/di@0.0.41
- @mosetta/stores@0.0.41
- @mosetta/server-action@0.0.41

## 0.0.40

### Patch Changes

- @mosetta/core@0.0.40
- @mosetta/di@0.0.40
- @mosetta/stores@0.0.40
- @mosetta/server-action@0.0.40

## 0.0.39

### Patch Changes

- @mosetta/server-action@0.0.39
- @mosetta/core@0.0.39
- @mosetta/di@0.0.39
- @mosetta/stores@0.0.39

## 0.0.38

### Patch Changes

- Add CI/CD delivery templates (GitHub Actions & GitLab CI), palette GUID identity with multi-brand palettes per project, and named draft channels with automatic revision cleanup.
  - @mosetta/core@0.0.38
  - @mosetta/di@0.0.38
  - @mosetta/stores@0.0.38
  - @mosetta/server-action@0.0.38

## 0.0.37

### Patch Changes

- @mosetta/core@0.0.37
- @mosetta/di@0.0.37
- @mosetta/stores@0.0.37
- @mosetta/server-action@0.0.37

## 0.0.36

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.36
  - @mosetta/server-action@0.0.36
  - @mosetta/di@0.0.36
  - @mosetta/stores@0.0.36

## 0.0.35

- Expose typed content, media and project-memory commands with saved resource identity and scope.
- Keep workbench roles and site icons with their palette and project data.

## 0.0.34

### Patch Changes

- The parts a palette plays in a workbench — its assistant, dictation — are the palette's own: `workbench` in `mosetta.json` (`{ "assistant": "<tile>.<action>", "transcribe": "<tile>.<action>" }`), carried by the palette's catalog entry, whichever way a site connects the palette. `service` is the grant alone; any other key in it is refused.
  - @mosetta/core@0.0.34
  - @mosetta/di@0.0.34
  - @mosetta/stores@0.0.34
  - @mosetta/server-action@0.0.34

## 0.0.33

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.33
  - @mosetta/core@0.0.33
  - @mosetta/di@0.0.33
  - @mosetta/stores@0.0.33

## 0.0.32

### Patch Changes

- A palette can offer itself as a service in its mosetta.json (`service: { grant, workbench }`): what it asks to call on a site that takes it, and the part it plays in that site's workbench (the assistant: which of its actions a turn of the conversation is). The site that publishes it lists it among its offers; a site that takes it keeps the part from the offer, takes the palette's blocks (its public code only), and declares where its services are (host capability `services`).
  - @mosetta/core@0.0.32
  - @mosetta/di@0.0.32
  - @mosetta/stores@0.0.32
  - @mosetta/server-action@0.0.32

## 0.0.31

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.31
  - @mosetta/core@0.0.31
  - @mosetta/di@0.0.31
  - @mosetta/stores@0.0.31

## 0.0.30

### Patch Changes

- b928b60: A site's memory — its notes, each person's conversations with the assistant, what it links from outside and its journal — is the editor's own code (its `memory` server module), no longer the host's: the host stops declaring `notes`, `conversations`, `journal` and `resources` and declares `repositories` instead — the person's own repositories to link, which need the platform's GitHub app. The platform's assistant and its MCP server ask the site's memory module as the person; a linked repository is read only through an installation GitHub said is its linker's. A one-off operator route carries the sites' journals and links out of the platform's registry into each site's own database.
  - @mosetta/core@0.0.30
  - @mosetta/di@0.0.30
  - @mosetta/stores@0.0.30
  - @mosetta/server-action@0.0.30

## 0.0.29

### Patch Changes

- @mosetta/core@0.0.29
- @mosetta/di@0.0.29
- @mosetta/stores@0.0.29
- @mosetta/server-action@0.0.29

## 0.0.28

### Patch Changes

- 8c92e38: A page's edits take `{"op":"ssr","node"?:id,"value":true|false|null}` — whether the server renders, as the editor's "server render" box sets it: on the page's root it decides for the page, false on a block leaves its branch to the browser, null takes the word back. A page made with the MCP server's `create_page` renders on the server from the start, as the workbench assistant's pages do.
- Updated dependencies [81174bd]
- Updated dependencies [b88a5d8]
  - @mosetta/server-action@0.0.28
  - @mosetta/core@0.0.28
  - @mosetta/di@0.0.28
  - @mosetta/stores@0.0.28

## 0.0.27

### Patch Changes

- 53659dc: A site's connector for assistants serves the host's own tools beside its palettes' tools.

  - `@mosetta/server-action/mcp`: `remoteMcpTools(url, options)` — a server whose tools are another MCP server's, every list and call forwarded with the caller's key; `joinedMcpServers(name, servers, instructions)` — several servers as one, the first to name a tool serving it, a call asking no server after the one that serves it; a tool's answer may carry pictures; a server's instructions may be found out at the handshake.
  - `@mosetta/content/host`: the capability `tools` — where a host speaks its own tools for the site.
  - `@mosetta/cloudflare`: the platform's host declares `tools` (`/__mosetta__/tools`) — the tools of the workbench's assistant (previews, pictures of pages, media, web pages, the site's code, notes, resources, icon, journal) as MCP, for the site's editors, a code call with a token made for it and taken back after.

- Updated dependencies [53659dc]
  - @mosetta/server-action@0.0.27
  - @mosetta/core@0.0.27
  - @mosetta/di@0.0.27
  - @mosetta/stores@0.0.27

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
  - @mosetta/core@0.0.26
  - @mosetta/di@0.0.26
  - @mosetta/stores@0.0.26

## 0.0.25

### Patch Changes

- Updated dependencies [794d26a]
  - @mosetta/server-action@0.0.25
  - @mosetta/core@0.0.25
  - @mosetta/di@0.0.25
  - @mosetta/stores@0.0.25

## 0.0.24

### Patch Changes

- @mosetta/core@0.0.24
- @mosetta/di@0.0.24
- @mosetta/stores@0.0.24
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
  - @mosetta/core@0.0.23
  - @mosetta/di@0.0.23
  - @mosetta/stores@0.0.23

## 0.0.22

### Patch Changes

- 7e99e44: A site's addresses: routes answered by server code instead of a page, kept and published like pages.

  - `@mosetta/server-action`: handlers (`ServerEndpoint`, `DiServerEndpoint`) get the request whole and answer with their own `Response` — status, headers, a stream; an action may describe itself and offer itself as a tool for assistants (`@DiServerAction(token, { description, tool, readOnly })`); a module says what it offers when the runner asks (`describeServices`, input schemas as JSON Schema via `jsonSchemaOf`).
  - `@mosetta/content`: a page document with `endpoint` is an address — a module's handler, or an MCP connector whose children are its tools (`@mosetta/content/endpoints`); the roots file keeps what the runner serves; page edits by operations moved here (`@mosetta/content/pageEdits`).
  - `@mosetta/server`: the runner serves addresses before the site — a handler's request whole, an MCP connector itself (tools are the site's actions, called as the signed-in person); `GET /api/server-action/` lists what the site's modules offer, to its editors; a page's render is never told the person's roles.
  - `@mosetta/cloudflare`: the host signs programs in itself (OAuth 2.1: metadata, dynamic registration, consent on the site's own page, PKCE, keys good on that site only), so an assistant connects to a site's MCP by its address.

- Updated dependencies [7e99e44]
  - @mosetta/server-action@0.0.22
  - @mosetta/core@0.0.22
  - @mosetta/di@0.0.22
  - @mosetta/stores@0.0.22

## 0.0.21

### Patch Changes

- @mosetta/core@0.0.21
- @mosetta/di@0.0.21
- @mosetta/stores@0.0.21
- @mosetta/server-action@0.0.21

## 0.0.20

### Patch Changes

- 8232205: `@mosetta/content/host`: a host describes what it keeps for the editor beyond the protocol's routes — an assistant, the project's notes, its secrets — by name, with the path where each answers (`HOST_CAPABILITIES`, `hostCapabilitiesOf`). A host's project description at `/__mosetta__/project` now carries `capabilities`; the editor offers what is declared and guesses no path.
  - @mosetta/core@0.0.20
  - @mosetta/di@0.0.20
  - @mosetta/stores@0.0.20
  - @mosetta/server-action@0.0.20

## 0.0.19

### Patch Changes

- @mosetta/server-action@0.0.19
- @mosetta/core@0.0.19
- @mosetta/di@0.0.19
- @mosetta/stores@0.0.19

## 0.0.18

### Patch Changes

- A page's head names its icon: the page's own (its meta's `icon`), else the site's icon the host hands to the render in `x-mosetta-site-icon` — previews too. A page's meta keeps an `icon`.
  - @mosetta/core@0.0.18
  - @mosetta/di@0.0.18
  - @mosetta/stores@0.0.18
  - @mosetta/server-action@0.0.18

## 0.0.17

### Patch Changes

- A page draft keeps the blocks it takes from drafts as `previewOverride` — the name and the rules a
  preview's address carries — and `EditingSession.setPreviewOverride` sets them. They were `overrides`,
  the name a preview page's leads carry too, and a live update of the page laid one over the other.
  - @mosetta/core@0.0.17
  - @mosetta/di@0.0.17
  - @mosetta/stores@0.0.17
  - @mosetta/server-action@0.0.17

## 0.0.16

### Patch Changes

- Draft blocks are looked at per tab and per page. A look is the tab's own: its rules ride the address
  (`?previewOverride=…`), the client router keeps them from page to page, and a button in the page's
  corner changes them; the key of a look lets its holder look at the site with any of its drafts. A
  page draft may take a block from a draft too (`overrides` on the page, `EditingSession.setPageOverrides`):
  its previews show it, its actions run the draft's server side, and the page is not published until
  the block is released. `mosetta push --draft` takes a `--note` (the last commit's subject by default).
  - @mosetta/server-action@0.0.16
  - @mosetta/core@0.0.16
  - @mosetta/di@0.0.16
  - @mosetta/stores@0.0.16

## 0.0.15

### Patch Changes

- A preview opens by its key alone: the workbench opens its own through the host, which makes the key
  for a signed-in editor (`/__mosetta__/preview/open`, `@mosetta/content/preview`). A look with draft
  blocks is turned on from the workbench too (`/__mosetta__/preview/look`), and a page in a look
  carries its leads, so the workbench's live updates of a draft show the draft blocks as well. The
  rules of a look and the leading of a page's references live in `@mosetta/content/preview`.
  - @mosetta/core@0.0.15
  - @mosetta/di@0.0.15
  - @mosetta/stores@0.0.15
  - @mosetta/server-action@0.0.15

## 0.0.14

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.14
  - @mosetta/di@0.0.14
  - @mosetta/server-action@0.0.14
  - @mosetta/stores@0.0.14

## 0.0.13

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.13
  - @mosetta/core@0.0.13
  - @mosetta/di@0.0.13
  - @mosetta/stores@0.0.13

## 0.0.12

### Patch Changes

- `@mosetta/react` ships AUTHORING.md: what a tile is made of and the rules it lives by — sides,
  settings and their schema, children and slots, styling, the editor side, server actions with their
  access, inputs and secrets, and what a project's tile palette on a platform may hold. A catalog entry
  (`@mosetta/content`) may name the public base of its tile host, for a block of a host other than the
  site's primary.
  - @mosetta/core@0.0.12
  - @mosetta/di@0.0.12
  - @mosetta/stores@0.0.12
  - @mosetta/server-action@0.0.12

## 0.0.11

### Patch Changes

- @mosetta/server-action@0.0.11
- @mosetta/core@0.0.11
- @mosetta/di@0.0.11
- @mosetta/stores@0.0.11

## 0.0.10

### Patch Changes

- @mosetta/core@0.0.10
- @mosetta/di@0.0.10
- @mosetta/stores@0.0.10
- @mosetta/server-action@0.0.10

## 0.0.9

### Patch Changes

- @mosetta/server-action@0.0.9
- @mosetta/core@0.0.9
- @mosetta/di@0.0.9
- @mosetta/stores@0.0.9

## 0.0.8

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.8
  - @mosetta/server-action@0.0.8
  - @mosetta/di@0.0.8
  - @mosetta/stores@0.0.8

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
  - @mosetta/core@0.0.7
  - @mosetta/stores@0.0.7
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
  - @mosetta/provider@0.0.6
  - @mosetta/server-action@0.0.6
  - @mosetta/core@0.0.6
  - @mosetta/di@0.0.6

## 0.0.5

### Patch Changes

- Updated dependencies [92417dc]
  - @mosetta/server-action@0.0.5
  - @mosetta/core@0.0.5
  - @mosetta/di@0.0.5
  - @mosetta/provider@0.0.5

## 0.0.4

### Patch Changes

- Updated dependencies [7577aa3]
  - @mosetta/server-action@0.0.4
  - @mosetta/core@0.0.4
  - @mosetta/di@0.0.4
  - @mosetta/provider@0.0.4

## 0.0.3

### Patch Changes

- Updated dependencies [1330d5d]
- Updated dependencies [886c43a]
  - @mosetta/provider@0.0.3
  - @mosetta/server-action@0.0.3
  - @mosetta/core@0.0.3
  - @mosetta/di@0.0.3

## 0.0.2

### Patch Changes

- The first versioned release. A deployed version never changes, and the stores keep every version
  deployed. A page runs one copy of each framework package — the newest its blocks were built with,
  or the version its root pins; the Framework distribution's updater lifts a page to its framework.
  - @mosetta/core@0.0.2
  - @mosetta/di@0.0.2
  - @mosetta/provider@0.0.2
  - @mosetta/server-action@0.0.2
