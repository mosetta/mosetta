---
"@mosetta/cli": patch
"@mosetta/scaffold": patch
---

The entry of a new project holds on every current pnpm. A scaffolded project keeps its `esbuild` build allowance in `pnpm-workspace.yaml` — `packages` for pnpm 9, `onlyBuiltDependencies` for pnpm 10, `allowBuilds` for pnpm 11+ — instead of `package.json#pnpm`, which pnpm 11 and 12 ignore; `pnpm install` ended there with `ERR_PNPM_IGNORED_BUILDS`. `mosetta init` prints its next steps with install, tests and build first and `mosetta dev` last, each line entering the project folder by itself.

`mosetta add tile <name>` brings a starter test `tests/<name>.test.ts` on `@mosetta/testing` where the project has it (`--no-test` leaves it out), so `pnpm test` finds and passes it at once, and prints three next steps: the page the tile goes on, that a schema imports `z` from `@mosetta/settings`, and the test.

`mosetta build` refuses a project with no tile, prefab or page of its own (`NOTHING_TO_BUILD`) instead of an empty `dist/` and a quiet exit 0; a `TS2307` on `zod` inside `tiles/` is followed by the import line to use; a `block.settings` mismatch names the file the fix is in — the token's (`*Common.ts`) or the action's.
