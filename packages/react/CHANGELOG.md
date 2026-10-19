# @mosetta/react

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
