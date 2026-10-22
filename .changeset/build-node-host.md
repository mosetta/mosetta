---
"@mosetta/build": patch
"@mosetta/cli": patch
---

The build's node host is an entry of the build: `@mosetta/build/node` gives the real file system,
the framework's files resolved from the installed build, and `buildDirectory(root, …)` — the build
of a palette that lies on disk with its dependencies installed, by the build installed for it. The
CLI builds with it, and so does a platform's build container: a palette is built by the framework
version its lock names. `systemjs`, whose files the build mixes into a page, is a dependency of the
build now, not of the CLI.
