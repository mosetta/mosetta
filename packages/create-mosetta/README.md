# create-mosetta

Create a new Mosetta project with a single command.

## Usage

With npm:

```bash
npm create mosetta@latest my-site
```

With pnpm:

```bash
pnpm create mosetta my-site
```

In the folder you are already in (no nested folder, no prompts — what an agent or a script uses):

```bash
npm create mosetta@latest . --yes
```

## Templates

- `starter` (default) — Hero tile, SQLite-backed counter tile, and a live `/` page.
- `blank` — Minimal welcome tile and `/` page.
- `blog` — Blog header, SQLite-backed post list/detail tile, and `/` + `/post/{slug}` pages.

## Flags

- `--template <starter|blank|blog>` — Choose a project template.
- `--yes`, `-y` — Skip interactive prompts and use defaults.
- `--help`, `-h` — Show usage instructions.

Example:

```bash
npm create mosetta@latest my-blog -- --template blog --yes
```

## Next Steps

The command prints them when it finishes: install, then the starter tests, then the build — and
`mosetta dev` last, because it keeps the terminal until `Ctrl+C`. Every printed line enters the
project folder by itself, so each one works on its own.

```bash
cd my-site
pnpm install
pnpm test
pnpm exec mosetta build
pnpm exec mosetta add tile pricingCard --server
pnpm test && pnpm exec mosetta build
pnpm dev
```

Open `/` to preview your site, or open `/workbench` with the one-time login link printed in the terminal to edit pages and tiles visually.

The generated `pnpm-workspace.yaml` lets `esbuild` run its install script on pnpm 9, 10 and 11+;
`npm install`, `bun install` and `yarn` ignore the file and work as before.
