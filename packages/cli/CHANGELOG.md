# @mosetta/cli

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
