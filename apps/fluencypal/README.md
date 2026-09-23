# FluencyPal blog

The first hosted distrojs application: a blog served from Cloudflare Workers with its content,
code and media in R2. The application itself is deliberately small — a root module, a fallback,
a home page and the editing workbench page. Article blocks arrive with the blog kit.

## Layout

- `modules/main` — the root component and its script facet (the browser entry of every page).
- `modules/fallback` — what renders when a block fails.
- `pages/home` — `/`, published revision 1.
- `pages/workbench` — `/workbench`, the editing workbench (behind the edit gate).
- `wrangler.jsonc` — the Worker of this project (`distro-fluencypal` on `fluencypal.mosetta.org`).
- `providers.example.json` — the shape of the provider registry the Worker and the deploy read.

## Stores

| store | bucket | how it is reached |
|---|---|---|
| public code (browser) | `distro-cdn`, folder `fluencypal/` | `https://cdn.mosetta.org/fluencypal/` (R2 custom domain) |
| private code (isolates) | `distro-fluencypal-private` | S3 API, credentials in the registry |
| content (pages, prefabs, config) | `distro-fluencypal-content` | S3 API, credentials in the registry |

## Deploying

1. Copy `providers.example.json` to `.distrojs/providers.json` (git-ignored) and fill in the
   account id and an R2 API token with read/write access to the three buckets.
2. Build and upload the distribution:

   ```bash
   pnpm --filter @distrojs/fluencypal build
   pnpm --filter @distrojs/fluencypal deploy -- --content
   ```

   `--content` also seeds `pages/`, `prefabs/` and `config.json` into the content bucket,
   skipping keys that already exist (`--force-content` overwrites them).
3. Give the Worker its secrets once, then deploy it:

   ```bash
   wrangler secret put PROVIDERS < .distrojs/providers.json
   wrangler secret put SESSION_SECRET
   wrangler deploy
   ```

   `SESSION_SECRET` is the platform's session key — the same value the sign-in Worker
   (`packages/cloudflare/wrangler.auth.jsonc`) holds.

The workbench opens at `https://fluencypal.mosetta.org/workbench`: without a session it sends
you to `auth.mosetta.org` to sign in with GitHub; the logins admitted to edit are the `EDITORS`
var in `wrangler.jsonc`.
