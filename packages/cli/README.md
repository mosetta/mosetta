# @mosetta/cli

The `mosetta` command: a development server and the build of a deployable tile palette.

```
mosetta dev   [--root <dir>] [--port <n>] [--runtime auto|workerd|node] [--write] [--no-typecheck]
mosetta build [--root <dir>] [--out <dir>] [--no-typecheck] [--released <descriptor url|file>]
mosetta add tile <name> [--server] [--no-settings] [--no-ui] [--no-styles] [--no-test]
mosetta push  [--root <dir>] [--target <name>] [--dry-run] [--draft]
mosetta login [--target <name> | --cabinet <origin>]
mosetta mcp   [--cabinet <origin> | --target <name>] [--api <origin>]
mosetta secret put <NAME> [--site <address>] [--tile <name> | --scope <path>] [--setting] < file
mosetta secret list [--site <address>]
mosetta secret remove <NAME> [--site <address>] [--tile <name> | --scope <path>]
mosetta version <patch|minor|major> [--package <brand|name>]
```

- `dev` uses Node to serve static assets, local SQLite, content and live reload on one port.
  Use Node.js 24 and install with optional dependencies enabled. The default `auto` uses
  verified workerd binaries on Linux (glibc x64/arm64) and Apple silicon. Windows and
  other unsupported hosts run trusted local code in Node worker threads. This mode has
  approximate resource limits and must only be used with trusted code.
  `--runtime auto|workerd|node` overrides `MOSETTA_DEV_RUNTIME`. A missing, corrupt or
  broken native executable on a supported host stops startup. To run a custom workerd,
  set `MOSETTA_WORKERD_BINARY` and `MOSETTA_WORKERD_SHA256` together.
  The workerd profile checks literal imports in private modules and warns on direct reads
  such as `process.env.API_KEY`. Host environment variables are unavailable in the guest.
  Supply application secrets through `SECRETS_TOKEN`.
- `build` writes `dist/public/` (what browsers may load: tile side artifacts, package tiles,
  stylesheets, the tile host descriptor) and `dist/private/` (server sides, root renderers), gated
  on a clean type check. `--released` leaves out what a platform already holds. A project with no
  tile, prefab or page of its own is refused with `NOTHING_TO_BUILD` instead of an empty `dist/`.
  A schema importing `z` from `zod` gets the line to import it from `@mosetta/settings`.
- `add tile` scaffolds a tile under `tiles/<name>/`, registers it in `package.json#exports` and,
  where `@mosetta/testing` is a dependency, adds `tests/<name>.test.ts` that `pnpm test` runs at
  once. It prints the next steps: the page the tile goes on, where `z` comes from, and the test.
- `push` releases the build through a platform's API: no store key on the machine, the platform
  checks every byte against the build's manifest. `--draft` sends a tile palette's build as a draft
  instead: no version is spent and the site does not change; `--note` says what it is for (by
  default, the last commit's subject). The answer is a link to the site with the draft's blocks,
  which works for anybody who has it for a week. The palette keeps its last 10 drafts.

The `mosetta` package on npm (`npx mosetta …`, `npm i -g mosetta`) is a shortcut to this one:
it hands every command to `@mosetta/cli`.

- `mcp` connects an assistant that speaks MCP (Claude Code, Codex, any client that runs a command) to
  an installation's tools — your sites, pages, drafts, blocks and code — signed in as you with the
  sign-in `mosetta login` keeps. No token goes into the assistant's settings, and signing in again
  needs no change there:

  ```
  mosetta login
  claude mcp add mosetta -- mosetta mcp
  ```

  `--cabinet <origin>` picks another installation (its API is `api.<that host>` unless `--api` says
  otherwise).

- `secret` sets a site's secrets and settings as its Secrets tab does, for a site you own. The value
  comes from standard input — `< file`, a pipe — and never from an argument, so it is in no shell
  history and no process list. A secret is sealed on the way in and never shown again; `--setting`
  keeps a plain setting, shown as it is. It goes to the site's own tiles, to one of them with
  `--tile`, or to the scope `--scope` names (`/` — every palette). The site is `--site`, else the
  linked target in `.mosetta/publish.json` or `package.json#name`.

A site is a folder with `package.json` (`exports` + `mosetta`), `tiles/` and
`pages/`.
