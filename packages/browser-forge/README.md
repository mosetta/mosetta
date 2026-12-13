# @mosetta/browser-forge

Provider-neutral browser tile forge for Mosetta palettes:

- **In-worker build & typecheck:** runs `@mosetta/build` (`esbuild-wasm` with dedicated worker) and warm `ts.createLanguageService` over an in-memory mutable filesystem (`MutableMemoryFileSystem`).
- **Package caching:** stores raw immutable npm `.tgz` tarballs in browser `Cache API` with SHA-512/SHA-256 `integrity` verification and LRU eviction, combining a fixed framework bundle with per-package fetches.
- **Sandboxed evaluation:** executes block settings schemas and server action descriptors inside a null-origin `<iframe sandbox="allow-scripts">` over `MessageChannel`.
- **Portable lockfile resolver:** resolves standard semver dependencies against abbreviated npm metadata into `pnpm-lock.yaml` v9, signaling fallback on exotic specifiers.

The [Forge palette](https://github.com/mosetta/forge) builds and distributes the worker,
WASM compiler, TypeScript module and standard library archive. To use the client in a
different UI, supply the four same-origin asset URLs to `BrowserForgeClient`.
