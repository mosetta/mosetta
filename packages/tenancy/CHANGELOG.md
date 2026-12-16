# @mosetta/tenancy

## 0.0.61

### Patch Changes

- @mosetta/content@0.0.61
- @mosetta/core@0.0.61
- @mosetta/identity@0.0.61
- @mosetta/server-action@0.0.61

## 0.0.59

- Paginate account sessions and program keys independently.

## 0.0.58

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.58
  - @mosetta/content@0.0.58
  - @mosetta/identity@0.0.58
  - @mosetta/server-action@0.0.58

## 0.0.57

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.57
  - @mosetta/content@0.0.57
  - @mosetta/identity@0.0.57
  - @mosetta/server-action@0.0.57

## 0.0.56

### Patch Changes

- Strict build/dev preflight & push schema diff (PM-0033), declarative settings migrations with mass palette upgrade & safe batch rollback (PM-0003), and bidirectional media sync in `mosetta content push/pull` (PM-0005).
- Updated dependencies
  - @mosetta/server-action@0.0.56
  - @mosetta/core@0.0.56
  - @mosetta/content@0.0.56
  - @mosetta/identity@0.0.56

## 0.0.55

### Patch Changes

- Updated dependencies
  - @mosetta/server-action@0.0.55
  - @mosetta/content@0.0.55
  - @mosetta/core@0.0.55
  - @mosetta/identity@0.0.55

## 0.0.54

### Patch Changes

- Reduce Workbench HTML GET and ServerAction latency across VPS and Cloudflare stages: non-blocking default-service bootstrap, service connection brand caching with NATS invalidation, per-request host identity memoization, trimmed editor execution grants, single-batch pages+prefabs listing, and conditional VPS manifest generation caching.
  - @mosetta/content@0.0.54
  - @mosetta/core@0.0.54
  - @mosetta/identity@0.0.54
  - @mosetta/server-action@0.0.54

## 0.0.53

### Patch Changes

- Accelerate Workbench Home and host with O(1) batched SQL read authorization, page-scoped ServerAction deduplication, bundled Home memory endpoint, and workerd-safe in-flight coalescing.
- Updated dependencies
  - @mosetta/content@0.0.53
  - @mosetta/server-action@0.0.53
  - @mosetta/core@0.0.53
  - @mosetta/identity@0.0.53

## 0.0.52

### Patch Changes

- Updated dependencies
  - @mosetta/core@0.0.52
  - @mosetta/content@0.0.52
  - @mosetta/identity@0.0.52
  - @mosetta/server-action@0.0.52

## 0.0.45

### Patch Changes

- Updated dependencies
  - @mosetta/content@0.0.45
  - @mosetta/server-action@0.0.45
  - @mosetta/core@0.0.45
  - @mosetta/identity@0.0.45

## 0.0.43

### Patch Changes

- Add AI Agent preset, human-readable project names in /account, right-aligned card actions with Delete and Clear ended (migration 0046), and in-place program key access editing (/account/program/edit).
- Updated dependencies
  - @mosetta/identity@0.0.43
  - @mosetta/server-action@0.0.43
  - @mosetta/content@0.0.43

## 0.0.42

### Patch Changes

- Add static long-lived CI program keys (selectable 30d/90d/1y/never expiration), consent presets with deep-link support, redesigned single-line token copy UI, one-line JSON support in `MOSETTA_TOKEN`, and hardened GitHub Actions workflow templates.
- Updated dependencies
  - @mosetta/identity@0.0.42
  - @mosetta/server-action@0.0.42
  - @mosetta/content@0.0.42

## 0.0.41

### Patch Changes

- @mosetta/content@0.0.41
- @mosetta/identity@0.0.41
- @mosetta/server-action@0.0.41

## 0.0.40

### Patch Changes

- @mosetta/content@0.0.40
- @mosetta/identity@0.0.40
- @mosetta/server-action@0.0.40

## 0.0.39

### Patch Changes

- @mosetta/server-action@0.0.39
- @mosetta/content@0.0.39
- @mosetta/identity@0.0.39

## 0.0.38

### Patch Changes

- Add CI/CD delivery templates (GitHub Actions & GitLab CI), palette GUID identity with multi-brand palettes per project, and named draft channels with automatic revision cleanup.
- Updated dependencies
  - @mosetta/content@0.0.38
  - @mosetta/identity@0.0.38
  - @mosetta/server-action@0.0.38

## 0.0.37

### Patch Changes

- @mosetta/content@0.0.37
- @mosetta/identity@0.0.37
- @mosetta/server-action@0.0.37

## 0.0.36

### Patch Changes

- Updated dependencies
  - @mosetta/identity@0.0.36
  - @mosetta/server-action@0.0.36
  - @mosetta/content@0.0.36

## 0.0.35

- Persist scopes, role grants, resource ownership and checked execution state.
- Preserve projects and people through identity migration, creation and non-destructive retirement.

## 0.0.34

## 0.0.33

### Patch Changes

- A service may be granted a site's own code: each call then comes with a key to the site's palette alone, taken back once it is answered (the site a call works for names it: `SITE_TOKEN.code`). A token may have a scope; one with a scope opens its palette's code at the API and nothing else. A service may also be granted the site's icon and the person's own repositories, and play one more part in a workbench — dictation. A host may name services every site of its takes; it connects them, and moves them to the newest version offered, as an editor opens the workbench.

## 0.0.32

### Patch Changes

- A palette can offer itself as a service in its mosetta.json (`service: { grant, workbench }`): what it asks to call on a site that takes it, and the part it plays in that site's workbench (the assistant: which of its actions a turn of the conversation is). The site that publishes it lists it among its offers; a site that takes it keeps the part from the offer, takes the palette's blocks (its public code only), and declares where its services are (host capability `services`).

## 0.0.31

## 0.0.30

## 0.0.29

## 0.0.28

### Patch Changes

- b88a5d8: Every project has a SQL database of its own, kept by the host and granted to its server actions: `DATABASE_TOKEN` gives a client shaped as Cloudflare D1's (`prepare().bind().first()/all()/raw()/run()`, `batch`, `exec`), so code and ORM drivers written for D1 run unchanged, plus `migrate(steps)` — the schema as named steps, each applied once. The database is SQLite in a Durable Object per project (`ProjectDatabase`, `PROJECT_DATABASE` binding) — the engine keeps the projects apart; the isolate holds a stub fixed to its project and names no database. `mosetta dev` runs the same object on local workerd, its file in `.mosetta/database/`. A platform may keep its registry in the cabinet project's database (`REGISTRY_FROM=database`, `CABINET_PROJECT`), read through the same client; `@mosetta/tenancy` exports its migrations as `REGISTRY_MIGRATIONS` for that, and how a token is made (`issueToken`, `labelOf`, the `mst_` prefix, the sign-in code) — the cabinet's own code manages a person's tokens, approves the CLI's sign-in, and makes and removes sites with the platform's store template from its own secrets (`@mosetta/cloudflare/provisioning` is exported for it: `provision`, `removeProject`, the stores of a project from the template); the cabinet's Worker answers the CLI's two session-less calls, the account, a site moved in, its icon and its secrets.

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

## 0.0.6

## 0.0.5

## 0.0.4

### Patch Changes

- 7577aa3: A server action asks the project's secrets by name — `SECRETS_TOKEN` (`get(name)` → the value or null) — and reads the
  request it answers — `REQUEST_TOKEN` (its address and headers). The host grants each server module's isolate a
  capability for its own scopes (`/`, `/<namespace>`, `/<namespace>/<module>`, the narrowest wins); no value sits in an
  isolate's env, and pages get none. The registry keeps a project's secrets and plain settings, sealed with AES-GCM under
  a root key the host provides. `mosetta dev` reads them from `.mosetta/secrets.json`.

## 0.0.3

### Patch Changes

- a8d5a2c: A person acts on the platform from a program with a platform token: `mosetta login` signs the CLI in by a code the
  person approves in the browser (a device flow), and keeps the token per installation in their config folder, readable
  by them only; `MOSETTA_TOKEN` wins over it. The registry keeps tokens as hashes only, and the CLI's sign-in requests;
  the cabinet's Worker makes, lists and revokes tokens and approves sign-ins.

## 0.0.2
