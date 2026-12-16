# @mosetta/server

## 0.0.61

### Patch Changes

- @mosetta/content@0.0.61
- @mosetta/core@0.0.61
- @mosetta/stores@0.0.61
- @mosetta/router@0.0.61
- @mosetta/runtime@0.0.61
- @mosetta/server-action@0.0.61
- @mosetta/settings@0.0.61
- @mosetta/telemetry-core@0.0.2

## 0.0.58

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.58
  - @mosetta/content@0.0.58
  - @mosetta/router@0.0.58
  - @mosetta/runtime@0.0.58
  - @mosetta/server-action@0.0.58
  - @mosetta/settings@0.0.58
  - @mosetta/stores@0.0.58
  - @mosetta/telemetry@0.0.12
  - @mosetta/tar@0.0.58

## 0.0.57

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.57
  - @mosetta/content@0.0.57
  - @mosetta/router@0.0.57
  - @mosetta/runtime@0.0.57
  - @mosetta/server-action@0.0.57
  - @mosetta/settings@0.0.57
  - @mosetta/stores@0.0.57
  - @mosetta/telemetry@0.0.11
  - @mosetta/tar@0.0.57

## 0.0.56

### Patch Changes

- Updated dependencies
  - @mosetta/settings@0.0.56
  - @mosetta/server-action@0.0.56
  - @mosetta/core@0.0.56
  - @mosetta/content@0.0.56
  - @mosetta/router@0.0.56
  - @mosetta/runtime@0.0.56
  - @mosetta/stores@0.0.56
  - @mosetta/telemetry@0.0.10
  - @mosetta/tar@0.0.56

## 0.0.55

### Patch Changes

- Add declarative `capabilities` and `optionalCapabilities` (`'block.settings' | 'content.read' | 'host.outbound'`) on `@DiServerAction` and `@DiServerStreamAction`, emit them into palette manifests at `mosetta build` with build-time parity verification against `ServerActionToken.blockContext`, remove `scope` from `useServerAction` / `useServerActionCall` in favor of automatic page-wide query deduplication, skip `BlockReader` / `siteManifestFor` unless `'block.settings'` is declared, and replace hardcoded action allowlists in `hostExecution.ts` with declarative capability evaluation and `capabilityPolicy`.
- Updated dependencies
  - @mosetta/server-action@0.0.55
  - @mosetta/content@0.0.55
  - @mosetta/core@0.0.55
  - @mosetta/stores@0.0.55
  - @mosetta/router@0.0.55
  - @mosetta/runtime@0.0.55
  - @mosetta/settings@0.0.55
  - @mosetta/tar@0.0.55
  - @mosetta/telemetry@0.0.9

## 0.0.54

### Patch Changes

- Reduce Workbench HTML GET and ServerAction latency across VPS and Cloudflare stages: non-blocking default-service bootstrap, service connection brand caching with NATS invalidation, per-request host identity memoization, trimmed editor execution grants, single-batch pages+prefabs listing, and conditional VPS manifest generation caching.
  - @mosetta/content@0.0.54
  - @mosetta/core@0.0.54
  - @mosetta/stores@0.0.54
  - @mosetta/router@0.0.54
  - @mosetta/runtime@0.0.54
  - @mosetta/server-action@0.0.54
  - @mosetta/settings@0.0.54
  - @mosetta/tar@0.0.54
  - @mosetta/telemetry@0.0.8

## 0.0.53

### Patch Changes

- Accelerate Workbench Home and host with O(1) batched SQL read authorization, page-scoped ServerAction deduplication, bundled Home memory endpoint, and workerd-safe in-flight coalescing.
- Updated dependencies
  - @mosetta/content@0.0.53
  - @mosetta/server-action@0.0.53
  - @mosetta/core@0.0.53
  - @mosetta/stores@0.0.53
  - @mosetta/router@0.0.53
  - @mosetta/runtime@0.0.53
  - @mosetta/settings@0.0.53
  - @mosetta/tar@0.0.53
  - @mosetta/telemetry@0.0.7

## 0.0.52

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.52
  - @mosetta/telemetry@0.0.6
  - @mosetta/content@0.0.52
  - @mosetta/router@0.0.52
  - @mosetta/runtime@0.0.52
  - @mosetta/server-action@0.0.52
  - @mosetta/settings@0.0.52
  - @mosetta/stores@0.0.52
  - @mosetta/tar@0.0.52

## 0.0.45

### Patch Changes

- Updated dependencies
  - @mosetta/content@0.0.45
  - @mosetta/server-action@0.0.45
  - @mosetta/stores@0.0.45
  - @mosetta/core@0.0.45
  - @mosetta/router@0.0.45
  - @mosetta/runtime@0.0.45
  - @mosetta/settings@0.0.45
  - @mosetta/tar@0.0.45
  - @mosetta/telemetry@0.0.3

## 0.0.43

### Patch Changes

- @mosetta/server-action@0.0.43
- @mosetta/content@0.0.43
- @mosetta/core@0.0.43
- @mosetta/stores@0.0.43
- @mosetta/router@0.0.43
- @mosetta/runtime@0.0.43
- @mosetta/settings@0.0.43
- @mosetta/tar@0.0.43

## 0.0.42

### Patch Changes

- @mosetta/server-action@0.0.42
- @mosetta/content@0.0.42
- @mosetta/core@0.0.42
- @mosetta/stores@0.0.42
- @mosetta/router@0.0.42
- @mosetta/runtime@0.0.42
- @mosetta/settings@0.0.42
- @mosetta/tar@0.0.42

## 0.0.41

### Patch Changes

- @mosetta/content@0.0.41
- @mosetta/core@0.0.41
- @mosetta/stores@0.0.41
- @mosetta/router@0.0.41
- @mosetta/runtime@0.0.41
- @mosetta/server-action@0.0.41
- @mosetta/settings@0.0.41
- @mosetta/tar@0.0.41

## 0.0.40

### Patch Changes

- @mosetta/content@0.0.40
- @mosetta/core@0.0.40
- @mosetta/stores@0.0.40
- @mosetta/router@0.0.40
- @mosetta/runtime@0.0.40
- @mosetta/server-action@0.0.40
- @mosetta/settings@0.0.40
- @mosetta/tar@0.0.40

## 0.0.39

### Patch Changes

- Replace Rollup and SystemJS with a unified esbuild build pipeline, passive factory artifacts (`globalThis.__mosetta__`), unified `@mosetta/runtime/loader` with native browser SRI, and AST-rewritten lazy dynamic `import()` (`__meta.import()` and `lazyDependencies`).
- Updated dependencies
  - @mosetta/runtime@0.0.39
  - @mosetta/server-action@0.0.39
  - @mosetta/content@0.0.39
  - @mosetta/core@0.0.39
  - @mosetta/stores@0.0.39
  - @mosetta/router@0.0.39
  - @mosetta/settings@0.0.39
  - @mosetta/tar@0.0.39

## 0.0.38

### Patch Changes

- Add CI/CD delivery templates (GitHub Actions & GitLab CI), palette GUID identity with multi-brand palettes per project, and named draft channels with automatic revision cleanup.
- Updated dependencies
  - @mosetta/content@0.0.38
  - @mosetta/core@0.0.38
  - @mosetta/stores@0.0.38
  - @mosetta/router@0.0.38
  - @mosetta/runtime@0.0.38
  - @mosetta/server-action@0.0.38
  - @mosetta/settings@0.0.38
  - @mosetta/tar@0.0.38

## 0.0.37

### Patch Changes

- @mosetta/content@0.0.37
- @mosetta/core@0.0.37
- @mosetta/stores@0.0.37
- @mosetta/router@0.0.37
- @mosetta/runtime@0.0.37
- @mosetta/server-action@0.0.37
- @mosetta/settings@0.0.37
- @mosetta/tar@0.0.37

## 0.0.36

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.36
  - @mosetta/server-action@0.0.36
  - @mosetta/content@0.0.36
  - @mosetta/runtime@0.0.36
  - @mosetta/settings@0.0.36
  - @mosetta/stores@0.0.36
  - @mosetta/router@0.0.36
  - @mosetta/tar@0.0.36

## 0.0.35

- Carry private caller, content and service capabilities through composed handlers.
- Keep saved preview targets and public rendering within their admitted source and resource boundaries.

## 0.0.34

### Patch Changes

- The parts a palette plays in a workbench — its assistant, dictation — are the palette's own: `workbench` in `mosetta.json` (`{ "assistant": "<tile>.<action>", "transcribe": "<tile>.<action>" }`), carried by the palette's catalog entry, whichever way a site connects the palette. `service` is the grant alone; any other key in it is refused.
- Updated dependencies
  - @mosetta/content@0.0.34
  - @mosetta/core@0.0.34
  - @mosetta/stores@0.0.34
  - @mosetta/router@0.0.34
  - @mosetta/runtime@0.0.34
  - @mosetta/server-action@0.0.34
  - @mosetta/tar@0.0.34

## 0.0.33

### Patch Changes

- A service may be granted a site's own code: each call then comes with a key to the site's palette alone, taken back once it is answered (the site a call works for names it: `SITE_TOKEN.code`). A token may have a scope; one with a scope opens its palette's code at the API and nothing else. A service may also be granted the site's icon and the person's own repositories, and play one more part in a workbench — dictation. A host may name services every site of its takes; it connects them, and moves them to the newest version offered, as an editor opens the workbench.
- Updated dependencies
  - @mosetta/server-action@0.0.33
  - @mosetta/content@0.0.33
  - @mosetta/core@0.0.33
  - @mosetta/stores@0.0.33
  - @mosetta/router@0.0.33
  - @mosetta/runtime@0.0.33
  - @mosetta/tar@0.0.33

## 0.0.32

### Patch Changes

- A palette can offer itself as a service in its mosetta.json (`service: { grant, workbench }`): what it asks to call on a site that takes it, and the part it plays in that site's workbench (the assistant: which of its actions a turn of the conversation is). The site that publishes it lists it among its offers; a site that takes it keeps the part from the offer, takes the palette's blocks (its public code only), and declares where its services are (host capability `services`).
- Updated dependencies
  - @mosetta/content@0.0.32
  - @mosetta/core@0.0.32
  - @mosetta/stores@0.0.32
  - @mosetta/router@0.0.32
  - @mosetta/runtime@0.0.32
  - @mosetta/server-action@0.0.32
  - @mosetta/tar@0.0.32

## 0.0.31

### Patch Changes

- An action can answer with a stream of events (`ServerStreamAction`, `ServerActionStreamToken`; in a block `useServerActionStream`, elsewhere `streamServerAction`): events as they come, the end or the error last, and the action told when its reader goes away.

  Every action knows the site it works for (`SITE_TOKEN`): the site's address, and a short key there for the person the host vouched for — so its code calls the site's other actions as that person. The connector for assistants takes the site and the key from it.

  A palette can be taken by another site as a service: its blocks render at the site that took it, its server runs at the site that publishes it. The hosts connect by a handshake the publisher's own code decides, forward each call with the connection's key and a delegation for the person limited to what the site granted, and carry the block the call comes from.

- Updated dependencies
  - @mosetta/server-action@0.0.31
  - @mosetta/router@0.0.31
  - @mosetta/content@0.0.31
  - @mosetta/core@0.0.31
  - @mosetta/stores@0.0.31
  - @mosetta/runtime@0.0.31
  - @mosetta/tar@0.0.31

## 0.0.30

### Patch Changes

- Updated dependencies [b928b60]
  - @mosetta/content@0.0.30
  - @mosetta/core@0.0.30
  - @mosetta/stores@0.0.30
  - @mosetta/router@0.0.30
  - @mosetta/runtime@0.0.30
  - @mosetta/server-action@0.0.30
  - @mosetta/tar@0.0.30

## 0.0.29

### Patch Changes

- @mosetta/content@0.0.29
- @mosetta/core@0.0.29
- @mosetta/stores@0.0.29
- @mosetta/router@0.0.29
- @mosetta/runtime@0.0.29
- @mosetta/server-action@0.0.29
- @mosetta/tar@0.0.29

## 0.0.28

### Patch Changes

- d63601e: Server-action isolates are composed with `node:os` as well as `node:fs` (`enable_nodejs_os_module`): packages that import it at the top level — the AI SDK's gateway does, through `@vercel/oidc` — load in a server action. `@mosetta/cloudflare/icons` is exported: a project's icon set from a picture or drawn by a model (`projectIconWith` over the registry, the project's stores and a model's keys, `iconFrom`), the words the platform's Worker speaks — the cabinet's own code sets a site's icon with them, and reads the person's account (`accountOf`) itself.
- b88a5d8: Every project has a SQL database of its own, kept by the host and granted to its server actions: `DATABASE_TOKEN` gives a client shaped as Cloudflare D1's (`prepare().bind().first()/all()/raw()/run()`, `batch`, `exec`), so code and ORM drivers written for D1 run unchanged, plus `migrate(steps)` — the schema as named steps, each applied once. The database is SQLite in a Durable Object per project (`ProjectDatabase`, `PROJECT_DATABASE` binding) — the engine keeps the projects apart; the isolate holds a stub fixed to its project and names no database. `mosetta dev` runs the same object on local workerd, its file in `.mosetta/database/`. A platform may keep its registry in the cabinet project's database (`REGISTRY_FROM=database`, `CABINET_PROJECT`), read through the same client; `@mosetta/tenancy` exports its migrations as `REGISTRY_MIGRATIONS` for that, and how a token is made (`issueToken`, `labelOf`, the `mst_` prefix, the sign-in code) — the cabinet's own code manages a person's tokens, approves the CLI's sign-in, and makes and removes sites with the platform's store template from its own secrets (`@mosetta/cloudflare/provisioning` is exported for it: `provision`, `removeProject`, the stores of a project from the template); the cabinet's Worker answers the CLI's two session-less calls, the account, a site moved in, its icon and its secrets.
- Updated dependencies [81174bd]
- Updated dependencies [8c92e38]
- Updated dependencies [b88a5d8]
  - @mosetta/server-action@0.0.28
  - @mosetta/content@0.0.28
  - @mosetta/core@0.0.28
  - @mosetta/stores@0.0.28
  - @mosetta/router@0.0.28
  - @mosetta/runtime@0.0.28
  - @mosetta/tar@0.0.28

## 0.0.27

### Patch Changes

- Updated dependencies [53659dc]
  - @mosetta/server-action@0.0.27
  - @mosetta/content@0.0.27
  - @mosetta/core@0.0.27
  - @mosetta/stores@0.0.27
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
  - @mosetta/content@0.0.26
  - @mosetta/core@0.0.26
  - @mosetta/stores@0.0.26
  - @mosetta/router@0.0.26
  - @mosetta/runtime@0.0.26
  - @mosetta/tar@0.0.26

## 0.0.25

### Patch Changes

- Updated dependencies [794d26a]
  - @mosetta/server-action@0.0.25
  - @mosetta/content@0.0.25
  - @mosetta/core@0.0.25
  - @mosetta/stores@0.0.25
  - @mosetta/router@0.0.25
  - @mosetta/runtime@0.0.25
  - @mosetta/tar@0.0.25

## 0.0.24

### Patch Changes

- ba3d567: A server action's own way out: where the host gives one (`SiteOutbound`), a request to the action's own site comes back in through the host — a handler calls the site's actions by `fetch` on Cloudflare too, where a zone's subrequest to itself would skip the Worker.
  - @mosetta/content@0.0.24
  - @mosetta/core@0.0.24
  - @mosetta/stores@0.0.24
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
  - @mosetta/content@0.0.23
  - @mosetta/core@0.0.23
  - @mosetta/stores@0.0.23
  - @mosetta/router@0.0.23
  - @mosetta/runtime@0.0.23
  - @mosetta/tar@0.0.23

## 0.0.22

### Patch Changes

- 7e99e44: A site's addresses: routes answered by server code instead of a page, kept and published like pages.

  - `@mosetta/server-action`: handlers (`ServerEndpoint`, `DiServerEndpoint`) get the request whole and answer with their own `Response` — status, headers, a stream; an action may describe itself and offer itself as a tool for assistants (`@DiServerAction(token, { description, tool, readOnly })`); a module says what it offers when the runner asks (`describeServices`, input schemas as JSON Schema via `jsonSchemaOf`).
  - `@mosetta/content`: a page document with `endpoint` is an address — a module's handler, or an MCP connector whose children are its tools (`@mosetta/content/endpoints`); the roots file keeps what the runner serves; page edits by operations moved here (`@mosetta/content/pageEdits`).
  - `@mosetta/server`: the runner serves addresses before the site — a handler's request whole, an MCP connector itself (tools are the site's actions, called as the signed-in person); `GET /api/server-action/` lists what the site's modules offer, to its editors; a page's render is never told the person's roles.
  - `@mosetta/cloudflare`: the host signs programs in itself (OAuth 2.1: metadata, dynamic registration, consent on the site's own page, PKCE, keys good on that site only), so an assistant connects to a site's MCP by its address.

- Updated dependencies [7e99e44]
  - @mosetta/server-action@0.0.22
  - @mosetta/content@0.0.22
  - @mosetta/core@0.0.22
  - @mosetta/stores@0.0.22
  - @mosetta/router@0.0.22
  - @mosetta/runtime@0.0.22
  - @mosetta/tar@0.0.22

## 0.0.21

### Patch Changes

- 5082ec7: The server render links a package the page's catalog keeps with the host at the host, whoever imports it — as the browser does. A block of another code source that imports such a package (`@mosetta/ui` in a tile palette built over the host's packages) used to be looked for beside the block, failed to link, and was left for the browser to render.
  - @mosetta/content@0.0.21
  - @mosetta/core@0.0.21
  - @mosetta/stores@0.0.21
  - @mosetta/router@0.0.21
  - @mosetta/runtime@0.0.21
  - @mosetta/server-action@0.0.21
  - @mosetta/tar@0.0.21

## 0.0.20

### Patch Changes

- 1352a46: `@mosetta/server/secrets`: a host's secrets — sealing under a root key (`aesGcmSealer`), scopes and resolution for a server module (`ProjectSecrets`), stores over SQL (`SqlSecrets`, `SECRETS_TABLE_SQL`) or an object store (`StoreSecrets`), and `secretsKeyOf` to read the root key from a key service's binding or a secret of the host's own. Any installation keeps its sites' secrets with them, not only the platform.
- Updated dependencies [8232205]
  - @mosetta/content@0.0.20
  - @mosetta/core@0.0.20
  - @mosetta/stores@0.0.20
  - @mosetta/router@0.0.20
  - @mosetta/runtime@0.0.20
  - @mosetta/server-action@0.0.20
  - @mosetta/tar@0.0.20

## 0.0.19

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.19
  - @mosetta/server-action@0.0.19
  - @mosetta/content@0.0.19
  - @mosetta/core@0.0.19
  - @mosetta/stores@0.0.19
  - @mosetta/router@0.0.19
  - @mosetta/tar@0.0.19

## 0.0.18

### Patch Changes

- A page's head names its icon: the page's own (its meta's `icon`), else the site's icon the host hands to the render in `x-mosetta-site-icon` — previews too. A page's meta keeps an `icon`.
- Updated dependencies
  - @mosetta/content@0.0.18
  - @mosetta/core@0.0.18
  - @mosetta/stores@0.0.18
  - @mosetta/router@0.0.18
  - @mosetta/runtime@0.0.18
  - @mosetta/server-action@0.0.18
  - @mosetta/tar@0.0.18

## 0.0.17

### Patch Changes

- A page draft keeps the blocks it takes from drafts as `previewOverride` — the name and the rules a
  preview's address carries — and `EditingSession.setPreviewOverride` sets them. They were `overrides`,
  the name a preview page's leads carry too, and a live update of the page laid one over the other.
- Updated dependencies
  - @mosetta/content@0.0.17
  - @mosetta/core@0.0.17
  - @mosetta/stores@0.0.17
  - @mosetta/router@0.0.17
  - @mosetta/runtime@0.0.17
  - @mosetta/server-action@0.0.17
  - @mosetta/tar@0.0.17

## 0.0.16

### Patch Changes

- Draft blocks are looked at per tab and per page. A look is the tab's own: its rules ride the address
  (`?previewOverride=…`), the client router keeps them from page to page, and a button in the page's
  corner changes them; the key of a look lets its holder look at the site with any of its drafts. A
  page draft may take a block from a draft too (`overrides` on the page, `EditingSession.setPageOverrides`):
  its previews show it, its actions run the draft's server side, and the page is not published until
  the block is released. `mosetta push --draft` takes a `--note` (the last commit's subject by default).
- Updated dependencies
  - @mosetta/content@0.0.16
  - @mosetta/runtime@0.0.16
  - @mosetta/server-action@0.0.16
  - @mosetta/core@0.0.16
  - @mosetta/stores@0.0.16
  - @mosetta/router@0.0.16
  - @mosetta/tar@0.0.16

## 0.0.15

### Patch Changes

- A preview opens by its key alone: the workbench opens its own through the host, which makes the key
  for a signed-in editor (`/__mosetta__/preview/open`, `@mosetta/content/preview`). A look with draft
  blocks is turned on from the workbench too (`/__mosetta__/preview/look`), and a page in a look
  carries its leads, so the workbench's live updates of a draft show the draft blocks as well. The
  rules of a look and the leading of a page's references live in `@mosetta/content/preview`.
- Updated dependencies
  - @mosetta/content@0.0.15
  - @mosetta/core@0.0.15
  - @mosetta/stores@0.0.15
  - @mosetta/router@0.0.15
  - @mosetta/runtime@0.0.15
  - @mosetta/server-action@0.0.15
  - @mosetta/tar@0.0.15

## 0.0.14

### Patch Changes

- Drafts and looks with draft blocks. A tile palette's build can be a DRAFT — `mosetta push --draft`:
  no version spent, the site unchanged, the palette keeps its last ten. Any page of the site opened
  with `?previewOverride=<brand>.<block>:<draft>` shows that block from the draft, whatever version
  the page names, its server side included — for the site's editors, or anybody with a shared link;
  `<brand>:<draft>` overrides every block of it. The runner lays the blocks asked for over the
  palette for that request only (a tile host may now be merged with an OVERLAY over another), and the
  site leads them to their draft where it aligns every page.
- Updated dependencies
  - @mosetta/core@0.0.14
  - @mosetta/content@0.0.14
  - @mosetta/runtime@0.0.14
  - @mosetta/server-action@0.0.14
  - @mosetta/stores@0.0.14
  - @mosetta/router@0.0.14
  - @mosetta/tar@0.0.14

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
  - @mosetta/content@0.0.13
  - @mosetta/core@0.0.13
  - @mosetta/stores@0.0.13
  - @mosetta/router@0.0.13
  - @mosetta/runtime@0.0.13
  - @mosetta/tar@0.0.13

## 0.0.12

### Patch Changes

- Updated dependencies
  - @mosetta/content@0.0.12
  - @mosetta/core@0.0.12
  - @mosetta/stores@0.0.12
  - @mosetta/router@0.0.12
  - @mosetta/runtime@0.0.12
  - @mosetta/server-action@0.0.12
  - @mosetta/tar@0.0.12

## 0.0.11

### Patch Changes

- Updated dependencies [eea103d]
  - @mosetta/runtime@0.0.11
  - @mosetta/server-action@0.0.11
  - @mosetta/content@0.0.11
  - @mosetta/core@0.0.11
  - @mosetta/stores@0.0.11
  - @mosetta/router@0.0.11
  - @mosetta/tar@0.0.11

## 0.0.10

### Patch Changes

- @mosetta/content@0.0.10
- @mosetta/core@0.0.10
- @mosetta/stores@0.0.10
- @mosetta/router@0.0.10
- @mosetta/runtime@0.0.10
- @mosetta/server-action@0.0.10
- @mosetta/tar@0.0.10

## 0.0.9

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.9
  - @mosetta/server-action@0.0.9
  - @mosetta/content@0.0.9
  - @mosetta/core@0.0.9
  - @mosetta/stores@0.0.9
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
  - @mosetta/core@0.0.8
  - @mosetta/server-action@0.0.8
  - @mosetta/content@0.0.8
  - @mosetta/runtime@0.0.8
  - @mosetta/stores@0.0.8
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
  - @mosetta/core@0.0.7
  - @mosetta/stores@0.0.7
  - @mosetta/content@0.0.7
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
  - @mosetta/provider@0.0.6
  - @mosetta/runtime@0.0.6
  - @mosetta/content@0.0.6
  - @mosetta/router@0.0.6
  - @mosetta/server-action@0.0.6
  - @mosetta/core@0.0.6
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
  - @mosetta/content@0.0.5
  - @mosetta/core@0.0.5
  - @mosetta/provider@0.0.5
  - @mosetta/router@0.0.5
  - @mosetta/runtime@0.0.5
  - @mosetta/tar@0.0.5

## 0.0.4

### Patch Changes

- 7577aa3: A server action asks the project's secrets by name — `SECRETS_TOKEN` (`get(name)` → the value or null) — and reads the
  request it answers — `REQUEST_TOKEN` (its address and headers). The host grants each server module's isolate a
  capability for its own scopes (`/`, `/<namespace>`, `/<namespace>/<module>`, the narrowest wins); no value sits in an
  isolate's env, and pages get none. The registry keeps a project's secrets and plain settings, sealed with AES-GCM under
  a root key the host provides. `mosetta dev` reads them from `.mosetta/secrets.json`.
- 7577aa3: A server module named `<name>.public.ts` answers visitors of the site, not only its editors: it is built, named and
  called like any server module, and its private descriptor says `public`. A host lets a non-editor's call on as a
  visitor's — with no identity, limited per site, module and address, a form's size at most — and the runner answers it
  from a public module only. Opening or closing a module under a version already released is refused.
- Updated dependencies [7577aa3]
  - @mosetta/server-action@0.0.4
  - @mosetta/content@0.0.4
  - @mosetta/core@0.0.4
  - @mosetta/provider@0.0.4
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
- 842344f: A page's stylesheets — and its loader — are fetched with CORS whether they carry a hash or not, so the copy a browser
  keeps has the CDN's CORS headers and a later CORS read of the same file is answered from it.
- Updated dependencies [1330d5d]
- Updated dependencies [886c43a]
  - @mosetta/provider@0.0.3
  - @mosetta/server-action@0.0.3
  - @mosetta/content@0.0.3
  - @mosetta/core@0.0.3
  - @mosetta/router@0.0.3
  - @mosetta/runtime@0.0.3
  - @mosetta/tar@0.0.3

## 0.0.2

### Patch Changes

- The first versioned release. A deployed version never changes, and the stores keep every version
  deployed. A page runs one copy of each framework package — the newest its blocks were built with,
  or the version its root pins; the Framework distribution's updater lifts a page to its framework.
- Updated dependencies
  - @mosetta/content@0.0.2
  - @mosetta/core@0.0.2
  - @mosetta/provider@0.0.2
  - @mosetta/router@0.0.2
  - @mosetta/runtime@0.0.2
  - @mosetta/server-action@0.0.2
  - @mosetta/tar@0.0.2
