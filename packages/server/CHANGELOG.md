# @mosetta/server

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
