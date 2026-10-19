# @mosetta/stores (formerly @mosetta/provider)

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

## 0.0.5

## 0.0.4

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

## 0.0.2
