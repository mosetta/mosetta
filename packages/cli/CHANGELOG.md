# @mosetta/cli

## 0.0.61

### Patch Changes

- b18fd0f: The entry of a new project holds on every current pnpm. A scaffolded project keeps its `esbuild` build allowance in `pnpm-workspace.yaml` — `packages` for pnpm 9, `onlyBuiltDependencies` for pnpm 10, `allowBuilds` for pnpm 11+ — instead of `package.json#pnpm`, which pnpm 11 and 12 ignore; `pnpm install` ended there with `ERR_PNPM_IGNORED_BUILDS`. `mosetta init` prints its next steps with install, tests and build first and `mosetta dev` last, each line entering the project folder by itself.

  `mosetta add tile <name>` brings a starter test `tests/<name>.test.ts` on `@mosetta/testing` where the project has it (`--no-test` leaves it out), so `pnpm test` finds and passes it at once, and prints three next steps: the page the tile goes on, that a schema imports `z` from `@mosetta/settings`, and the test.

  `mosetta build` refuses a project with no tile, prefab or page of its own (`NOTHING_TO_BUILD`) instead of an empty `dist/` and a quiet exit 0; a `TS2307` on `zod` inside `tiles/` is followed by the import line to use; a `block.settings` mismatch names the file the fix is in — the token's (`*Common.ts`) or the action's.

- Updated dependencies [b18fd0f]
  - @mosetta/scaffold@0.0.14
  - @mosetta/dev-runtime@0.0.20
  - @mosetta/build@0.0.61
  - @mosetta/stores@0.0.61
  - @mosetta/runtime@0.0.61
  - @mosetta/server@0.0.61
  - @mosetta/settings@0.0.61

## 0.0.58

### Patch Changes

- Updated dependencies
  - @mosetta/build@0.0.58
  - @mosetta/dev-runtime@0.0.18
  - @mosetta/runtime@0.0.58
  - @mosetta/scaffold@0.0.13
  - @mosetta/server@0.0.58
  - @mosetta/settings@0.0.58
  - @mosetta/stores@0.0.58

## 0.0.57

### Patch Changes

- @mosetta/dev-runtime@0.0.17
- @mosetta/runtime@0.0.57
- @mosetta/scaffold@0.0.12
- @mosetta/server@0.0.57
- @mosetta/settings@0.0.57
- @mosetta/stores@0.0.57
- @mosetta/build@0.0.57

## 0.0.56

### Patch Changes

- Strict build/dev preflight & push schema diff (PM-0033), declarative settings migrations with mass palette upgrade & safe batch rollback (PM-0003), and bidirectional media sync in `mosetta content push/pull` (PM-0005).
- Updated dependencies
  - @mosetta/settings@0.0.56
  - @mosetta/build@0.0.56
  - @mosetta/dev-runtime@0.0.16
  - @mosetta/server@0.0.56
  - @mosetta/runtime@0.0.56
  - @mosetta/scaffold@0.0.11
  - @mosetta/stores@0.0.56

## 0.0.55

### Patch Changes

- Updated dependencies
  - @mosetta/build@0.0.55
  - @mosetta/server@0.0.55
  - @mosetta/dev-runtime@0.0.15
  - @mosetta/stores@0.0.55
  - @mosetta/runtime@0.0.55
  - @mosetta/scaffold@0.0.10

## 0.0.54

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.54
  - @mosetta/build@0.0.54
  - @mosetta/dev-runtime@0.0.14
  - @mosetta/stores@0.0.54
  - @mosetta/runtime@0.0.54
  - @mosetta/scaffold@0.0.9

## 0.0.53

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.53
  - @mosetta/dev-runtime@0.0.13
  - @mosetta/build@0.0.53
  - @mosetta/stores@0.0.53
  - @mosetta/runtime@0.0.53
  - @mosetta/scaffold@0.0.8

## 0.0.52

### Patch Changes

- @mosetta/dev-runtime@0.0.12
- @mosetta/runtime@0.0.52
- @mosetta/scaffold@0.0.7
- @mosetta/server@0.0.52
- @mosetta/stores@0.0.52
- @mosetta/build@0.0.52

## 0.0.45

### Patch Changes

- Updated dependencies
  - @mosetta/stores@0.0.45
  - @mosetta/dev-runtime@0.0.10
  - @mosetta/server@0.0.45
  - @mosetta/build@0.0.45
  - @mosetta/runtime@0.0.45
  - @mosetta/scaffold@0.0.5

## 0.0.43

### Patch Changes

- @mosetta/build@0.0.43
- @mosetta/dev-runtime@0.0.8
- @mosetta/server@0.0.43
- @mosetta/stores@0.0.43
- @mosetta/runtime@0.0.43

## 0.0.42

### Patch Changes

- Add static long-lived CI program keys (selectable 30d/90d/1y/never expiration), consent presets with deep-link support, redesigned single-line token copy UI, one-line JSON support in `MOSETTA_TOKEN`, and hardened GitHub Actions workflow templates.
- Updated dependencies
  - @mosetta/scaffold@0.0.3
  - @mosetta/dev-runtime@0.0.7
  - @mosetta/build@0.0.42
  - @mosetta/server@0.0.42
  - @mosetta/stores@0.0.42
  - @mosetta/runtime@0.0.42

## 0.0.41

### Patch Changes

- Updated dependencies
  - @mosetta/build@0.0.41
  - @mosetta/stores@0.0.41
  - @mosetta/runtime@0.0.41
  - @mosetta/server@0.0.41
  - @mosetta/dev-runtime@0.0.6

## 0.0.40

### Patch Changes

- Shift SourceMap v3 VLQ columns after dynamic `import()` AST rewrites for exact minified column accuracy, parallelize native esbuild compilation phases deterministically (tiles, BFS dependency waves, shared CSS, server monoliths, SSR), and stabilize default SSR sourcemap virtual paths.
- Updated dependencies
  - @mosetta/build@0.0.40
  - @mosetta/stores@0.0.40
  - @mosetta/runtime@0.0.40
  - @mosetta/server@0.0.40
  - @mosetta/dev-runtime@0.0.5

## 0.0.39

### Patch Changes

- Replace Rollup and SystemJS with a unified esbuild build pipeline, passive factory artifacts (`globalThis.__mosetta__`), unified `@mosetta/runtime/loader` with native browser SRI, and AST-rewritten lazy dynamic `import()` (`__meta.import()` and `lazyDependencies`).
- Updated dependencies
  - @mosetta/build@0.0.39
  - @mosetta/runtime@0.0.39
  - @mosetta/server@0.0.39
  - @mosetta/dev-runtime@0.0.4
  - @mosetta/stores@0.0.39

## 0.0.38

### Patch Changes

- Add CI/CD delivery templates (GitHub Actions & GitLab CI), palette GUID identity with multi-brand palettes per project, and named draft channels with automatic revision cleanup.
- Updated dependencies
  - @mosetta/server@0.0.38
  - @mosetta/scaffold@0.0.2
  - @mosetta/dev-runtime@0.0.3
  - @mosetta/build@0.0.38
  - @mosetta/stores@0.0.38
  - @mosetta/runtime@0.0.38

## 0.0.37

### Patch Changes

- @mosetta/build@0.0.37
- @mosetta/stores@0.0.37
- @mosetta/runtime@0.0.37
- @mosetta/server@0.0.37
- @mosetta/dev-runtime@0.0.2

## 0.0.36

### Patch Changes

- @mosetta/runtime@0.0.36
- @mosetta/server@0.0.36
- @mosetta/build@0.0.36
- @mosetta/stores@0.0.36

## 0.0.35

- Sign programs in through the installation identity authority with bounded permissions and refresh sessions.
- Carry scoped content, code and secret operations through the protected API transport.

## 0.0.34

### Patch Changes

- Updated dependencies
  - @mosetta/build@0.0.34
  - @mosetta/server@0.0.34
  - @mosetta/stores@0.0.34
  - @mosetta/runtime@0.0.34

## 0.0.33

### Patch Changes

- Updated dependencies
  - @mosetta/build@0.0.33
  - @mosetta/server@0.0.33
  - @mosetta/stores@0.0.33
  - @mosetta/runtime@0.0.33

## 0.0.32

### Patch Changes

- Updated dependencies
  - @mosetta/build@0.0.32
  - @mosetta/server@0.0.32
  - @mosetta/stores@0.0.32
  - @mosetta/runtime@0.0.32

## 0.0.31

### Patch Changes

- An action can answer with a stream of events (`ServerStreamAction`, `ServerActionStreamToken`; in a block `useServerActionStream`, elsewhere `streamServerAction`): events as they come, the end or the error last, and the action told when its reader goes away.

  Every action knows the site it works for (`SITE_TOKEN`): the site's address, and a short key there for the person the host vouched for — so its code calls the site's other actions as that person. The connector for assistants takes the site and the key from it.

  A palette can be taken by another site as a service: its blocks render at the site that took it, its server runs at the site that publishes it. The hosts connect by a handshake the publisher's own code decides, forward each call with the connection's key and a delegation for the person limited to what the site granted, and carry the block the call comes from.

- Updated dependencies
  - @mosetta/server@0.0.31
  - @mosetta/build@0.0.31
  - @mosetta/stores@0.0.31
  - @mosetta/runtime@0.0.31

## 0.0.30

### Patch Changes

- @mosetta/server@0.0.30
- @mosetta/build@0.0.30
- @mosetta/stores@0.0.30
- @mosetta/runtime@0.0.30

## 0.0.29

### Patch Changes

- 866e139: A site's secrets are set where they are sealed — on the site's own host (`/__mosetta__/secrets`). The cabinet's front takes `/__mosetta__/sites/<name>/secrets` there for the person it vouches for: signed in on a page of the cabinet, or a program with the person's platform token. The cabinet's Worker no longer answers `/__mosetta__/projects` (the account, a project's secrets) and holds no root key; the account is the cabinet's own code. `mosetta secret` goes the same way, by the site's name; its default scope is the brand of `mosetta.json`, else the site's name.
  - @mosetta/build@0.0.29
  - @mosetta/stores@0.0.29
  - @mosetta/runtime@0.0.29
  - @mosetta/server@0.0.29

## 0.0.28

### Patch Changes

- c3a1fce: `mosetta secret put|list|remove` sets a site's secrets and settings from the command line, the value from standard input alone — never an argument. The cabinet's projects API takes the platform's token besides the session, so a program acts as its holder.
- b88a5d8: Every project has a SQL database of its own, kept by the host and granted to its server actions: `DATABASE_TOKEN` gives a client shaped as Cloudflare D1's (`prepare().bind().first()/all()/raw()/run()`, `batch`, `exec`), so code and ORM drivers written for D1 run unchanged, plus `migrate(steps)` — the schema as named steps, each applied once. The database is SQLite in a Durable Object per project (`ProjectDatabase`, `PROJECT_DATABASE` binding) — the engine keeps the projects apart; the isolate holds a stub fixed to its project and names no database. `mosetta dev` runs the same object on local workerd, its file in `.mosetta/database/`. A platform may keep its registry in the cabinet project's database (`REGISTRY_FROM=database`, `CABINET_PROJECT`), read through the same client; `@mosetta/tenancy` exports its migrations as `REGISTRY_MIGRATIONS` for that, and how a token is made (`issueToken`, `labelOf`, the `mst_` prefix, the sign-in code) — the cabinet's own code manages a person's tokens, approves the CLI's sign-in, and makes and removes sites with the platform's store template from its own secrets (`@mosetta/cloudflare/provisioning` is exported for it: `provision`, `removeProject`, the stores of a project from the template); the cabinet's Worker answers the CLI's two session-less calls, the account, a site moved in, its icon and its secrets.
- Updated dependencies [d63601e]
- Updated dependencies [b88a5d8]
  - @mosetta/server@0.0.28
  - @mosetta/build@0.0.28
  - @mosetta/stores@0.0.28
  - @mosetta/runtime@0.0.28

## 0.0.27

### Patch Changes

- @mosetta/build@0.0.27
- @mosetta/server@0.0.27
- @mosetta/stores@0.0.27
- @mosetta/runtime@0.0.27

## 0.0.26

### Patch Changes

- Updated dependencies [f8f342b]
  - @mosetta/server@0.0.26
  - @mosetta/build@0.0.26
  - @mosetta/stores@0.0.26
  - @mosetta/runtime@0.0.26

## 0.0.25

### Patch Changes

- @mosetta/build@0.0.25
- @mosetta/server@0.0.25
- @mosetta/stores@0.0.25
- @mosetta/runtime@0.0.25

## 0.0.24

### Patch Changes

- Updated dependencies [ba3d567]
  - @mosetta/server@0.0.24
  - @mosetta/build@0.0.24
  - @mosetta/stores@0.0.24
  - @mosetta/runtime@0.0.24

## 0.0.23

### Patch Changes

- Updated dependencies [d5114f4]
  - @mosetta/server@0.0.23
  - @mosetta/build@0.0.23
  - @mosetta/stores@0.0.23
  - @mosetta/runtime@0.0.23

## 0.0.22

### Patch Changes

- 071f383: `mosetta mcp`: an installation's MCP for an assistant that runs a command (Claude Code, Codex), signed in with the CLI's own `mosetta login` — no token in the assistant's settings.
- Updated dependencies [7e99e44]
  - @mosetta/server@0.0.22
  - @mosetta/build@0.0.22
  - @mosetta/stores@0.0.22
  - @mosetta/runtime@0.0.22

## 0.0.21

### Patch Changes

- Updated dependencies [5082ec7]
  - @mosetta/server@0.0.21
  - @mosetta/build@0.0.21
  - @mosetta/stores@0.0.21
  - @mosetta/runtime@0.0.21

## 0.0.20

### Patch Changes

- Updated dependencies [1352a46]
  - @mosetta/server@0.0.20
  - @mosetta/build@0.0.20
  - @mosetta/stores@0.0.20
  - @mosetta/runtime@0.0.20

## 0.0.19

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.19
  - @mosetta/build@0.0.19
  - @mosetta/server@0.0.19
  - @mosetta/stores@0.0.19

## 0.0.18

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.18
  - @mosetta/build@0.0.18
  - @mosetta/stores@0.0.18
  - @mosetta/runtime@0.0.18

## 0.0.17

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.17
  - @mosetta/build@0.0.17
  - @mosetta/stores@0.0.17
  - @mosetta/runtime@0.0.17

## 0.0.16

### Patch Changes

- Draft blocks are looked at per tab and per page. A look is the tab's own: its rules ride the address
  (`?previewOverride=…`), the client router keeps them from page to page, and a button in the page's
  corner changes them; the key of a look lets its holder look at the site with any of its drafts. A
  page draft may take a block from a draft too (`overrides` on the page, `EditingSession.setPageOverrides`):
  its previews show it, its actions run the draft's server side, and the page is not published until
  the block is released. `mosetta push --draft` takes a `--note` (the last commit's subject by default).
- Updated dependencies
  - @mosetta/server@0.0.16
  - @mosetta/runtime@0.0.16
  - @mosetta/build@0.0.16
  - @mosetta/stores@0.0.16

## 0.0.15

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.15
  - @mosetta/build@0.0.15
  - @mosetta/stores@0.0.15
  - @mosetta/runtime@0.0.15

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
  - @mosetta/server@0.0.14
  - @mosetta/runtime@0.0.14
  - @mosetta/build@0.0.14
  - @mosetta/stores@0.0.14

## 0.0.13

### Patch Changes

- Updated dependencies
  - @mosetta/server@0.0.13
  - @mosetta/build@0.0.13
  - @mosetta/stores@0.0.13
  - @mosetta/runtime@0.0.13

## 0.0.12

### Patch Changes

- @mosetta/server@0.0.12
- @mosetta/build@0.0.12
- @mosetta/stores@0.0.12
- @mosetta/runtime@0.0.12

## 0.0.11

### Patch Changes

- Updated dependencies [eea103d]
  - @mosetta/runtime@0.0.11
  - @mosetta/build@0.0.11
  - @mosetta/server@0.0.11
  - @mosetta/stores@0.0.11

## 0.0.10

### Patch Changes

- 95b93d5: The build's node host is an entry of the build: `@mosetta/build/node` gives the real file system,
  the framework's files resolved from the installed build, and `buildDirectory(root, …)` — the build
  of a palette that lies on disk with its dependencies installed, by the build installed for it. The
  CLI builds with it, and so does a platform's build container: a palette is built by the framework
  version its lock names. `systemjs`, whose files the build mixes into a page, is a dependency of the
  build now, not of the CLI.
- Updated dependencies [95b93d5]
  - @mosetta/build@0.0.10
  - @mosetta/stores@0.0.10
  - @mosetta/runtime@0.0.10
  - @mosetta/server@0.0.10

## 0.0.9

### Patch Changes

- Updated dependencies
  - @mosetta/runtime@0.0.9
  - @mosetta/build@0.0.9
  - @mosetta/server@0.0.9
  - @mosetta/stores@0.0.9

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
  - @mosetta/build@0.0.8
  - @mosetta/runtime@0.0.8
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
  - @mosetta/runtime@0.0.7
  - @mosetta/server@0.0.7
  - @mosetta/build@0.0.7
  - @mosetta/stores@0.0.7

## 0.0.6

### Patch Changes

- Updated dependencies
  - @mosetta/provider@0.0.6
  - @mosetta/server@0.0.6
  - @mosetta/runtime@0.0.6
  - @mosetta/build@0.0.6

## 0.0.5

### Patch Changes

- Updated dependencies [92417dc]
  - @mosetta/server@0.0.5
  - @mosetta/build@0.0.5
  - @mosetta/provider@0.0.5
  - @mosetta/runtime@0.0.5

## 0.0.4

### Patch Changes

- 7577aa3: A server action asks the project's secrets by name — `SECRETS_TOKEN` (`get(name)` → the value or null) — and reads the
  request it answers — `REQUEST_TOKEN` (its address and headers). The host grants each server module's isolate a
  capability for its own scopes (`/`, `/<namespace>`, `/<namespace>/<module>`, the narrowest wins); no value sits in an
  isolate's env, and pages get none. The registry keeps a project's secrets and plain settings, sealed with AES-GCM under
  a root key the host provides. `mosetta dev` reads them from `.mosetta/secrets.json`.
- Updated dependencies [7577aa3]
- Updated dependencies [7577aa3]
  - @mosetta/server@0.0.4
  - @mosetta/build@0.0.4
  - @mosetta/provider@0.0.4
  - @mosetta/runtime@0.0.4

## 0.0.3

### Patch Changes

- a8d5a2c: A person acts on the platform from a program with a platform token: `mosetta login` signs the CLI in by a code the
  person approves in the browser (a device flow), and keeps the token per installation in their config folder, readable
  by them only; `MOSETTA_TOKEN` wins over it. The registry keeps tokens as hashes only, and the CLI's sign-in requests;
  the cabinet's Worker makes, lists and revokes tokens and approves sign-ins.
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
- Updated dependencies [886c43a]
- Updated dependencies [842344f]
  - @mosetta/build@0.0.3
  - @mosetta/provider@0.0.3
  - @mosetta/server@0.0.3
  - @mosetta/runtime@0.0.3

## 0.0.2

### Patch Changes

- The first versioned release. A deployed version never changes, and the stores keep every version
  deployed. A page runs one copy of each framework package — the newest its blocks were built with,
  or the version its root pins; the Framework distribution's updater lifts a page to its framework.
- Updated dependencies
  - @mosetta/server@0.0.2
  - @mosetta/build@0.0.2
  - @mosetta/provider@0.0.2
  - @mosetta/runtime@0.0.2
