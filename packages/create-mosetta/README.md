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

## Templates

- `starter` (default) — Hero tile, SQLite-backed counter tile, and a live `/` page.
- `blank` — Minimal welcome tile and `/` page.
- `blog` — Blog header, SQLite-backed post list/detail tile, and `/` + `/post/{slug}` pages.

## Flags

- `--template <starter|blank|blog>` — Choose a project template.
- `--brand <name>` — Set the lower-kebab brand slug used for tile references.
- `--yes`, `-y` — Skip interactive prompts and use defaults.
- `--help`, `-h` — Show usage instructions.

Example:

```bash
npm create mosetta@latest my-blog -- --template blog --brand my-blog --yes
```

## Next Steps

```bash
cd my-site
pnpm install
pnpm dev
```

Open `/` to preview your site, or open `/workbench` with the one-time login link printed in the terminal to edit pages and tiles visually.
