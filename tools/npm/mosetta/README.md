# `mosetta` (npm)

The `mosetta` name on npm is a shortcut to the CLI, [`@mosetta/cli`](../../../packages/cli): every
command is handed to it unchanged.

```bash
npx mosetta --help
npx mosetta add tile pricingCard --server
npm i -g mosetta
```

It replaces the placeholder `mosetta@0.0.1`, which had no command: `npm i -g mosetta` succeeded and
the next `mosetta …` failed with `command not found`. A new project does not need the package:

```bash
npm create mosetta@latest . --yes
```

## Publish

The package is not a workspace member, so Changesets does not release it. It pins one exact
`@mosetta/cli`, so publish it after that version is on npm, and bump the pin with every CLI release
(`packages/cli/package.json`).

```bash
cd tools/npm/mosetta
# the pin names a version that is already published
npm view @mosetta/cli@0.0.62 version
npm pack --dry-run
npm publish --access public
```

The publisher is the npm account that owns the `mosetta` package. After publishing, check that the
shortcut starts:

```bash
npx --yes mosetta@0.0.3 --help
```
