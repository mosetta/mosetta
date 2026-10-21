# @mosetta/cli

The `mosetta` command: a development server and the build of a deployable tile palette.

```
mosetta dev   [--root <dir>] [--port <n>] [--write] [--no-typecheck]
mosetta build [--root <dir>] [--out <dir>] [--no-typecheck] [--released <descriptor url|file>]
mosetta push  [--root <dir>] [--target <name>] [--dry-run]
mosetta login [--target <name>]
mosetta version <patch|minor|major> [--package <brand|name>]
```

- `dev` builds in memory and serves everything on one port — the factory in workerd, static
  assets, the content write channel and live reload — while node only builds and watches files.
- `build` writes `dist/public/` (what browsers may load: tile side artifacts, package tiles,
  stylesheets, the tile host descriptor) and `dist/private/` (server sides, root renderers), gated
  on a clean type check. `--released` leaves out what a platform already holds.
- `push` releases the build through a platform's API: no store key on the machine, the platform
  checks every byte against the build's manifest.

A site is a folder with `mosetta.json` (its brand and the tile palettes it uses), `tiles/` and
`pages/`.
