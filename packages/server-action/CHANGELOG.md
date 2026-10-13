# @mosetta/server-action

## 0.0.3

### Patch Changes

- 1330d5d: Code is published THROUGH a platform: `mosetta push` describes the build (both catalogs, every file with its SHA-256,
  the commit it comes from), asks the platform's API for a plan and sends the files it asks for — no store key on the
  publisher's side. The release rules check a fresh module's bytes against the catalog entry that vouches for them, on
  either path. A runner can grant stores to server actions only (found by name), never read for its own modules — how
  the platform's API writes code stores whose keys stay with its host; the host names the publish target in a header of
  its own, beside the caller's identity.
- Updated dependencies [1330d5d]
- Updated dependencies [886c43a]
  - @mosetta/provider@0.0.3
  - @mosetta/di@0.0.3
  - @mosetta/router@0.0.3
  - @mosetta/runtime@0.0.3

## 0.0.2

### Patch Changes

- @mosetta/di@0.0.2
- @mosetta/provider@0.0.2
- @mosetta/router@0.0.2
- @mosetta/runtime@0.0.2
