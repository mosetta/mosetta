# Mosetta E2E & API Canary Suite

Scheduled live-environment verification suite for Mosetta (`prod` and `stage`), combining a fast zero-browser HTTP/MCP/Media/Forge latency profiler with full Playwright UI E2E coverage:

1. **`scripts/apiSmoke.mjs` (`pnpm run test:api-smoke`)** — headless API & protocol smoke + latency profiler (pure Node 22 `fetch`, zero Playwright/Chromium):
   - Public front (`/`), `/robots.txt`, `/sitemap.xml`, `404`, `auth` JWKS, unauthenticated `/mcp` (`401`).
   - Pure HTTP SSO exchange into Cabinet (`platform.mosetta.*`), `myAccount`, `createSite`, sealed + plain site secrets API (verifying no secret leakage).
   - Pure HTTP SSO exchange into the freshly provisioned site and every host door (`/__mosetta__/project`, `/services`, `/scopes` create+rename, `/members` role define+delete, `/invitations` create+revoke, `/distributions` palette toggle, `/translate`).
   - Pure HTTP OAuth program key minting on `auth.mosetta.*`, full MCP JSON-RPC protocol (`initialize`, `tools/list`, `list_sites`, `list_scopes`, `list_pages`, `list_blocks`, `describe_block`, prefab create+publish, page create+`edit_draft`+`share_preview`+anonymous verify+publish+live SSR/sitemap verify+`create_draft`+`discard_draft`, and media upload → R2 `PUT` → `complete_media` → `publish_media` → anonymous CDN `GET`).
   - Custom palette Cloud Forge (`GET/POST /sources`, `POST /check`, `POST /release`).
   - Guaranteed `finally` cleanup: revokes the minted program token (verifying `401` on `/mcp`) and retires the site (verifying `404`).
   - Profiles latency (`durationMs`, `server-timing`, `cf-ray`, p50/p95/max, Top-5 slowest), writes `api-smoke-report.json`, and appends a Markdown latency report to `$GITHUB_STEP_SUMMARY`.

2. **`tests/public-front.spec.mjs` (`pnpm run test:public`)** — anonymous browser check of the public landing page (`mosetta.org` / `mosetta.dev`), images, `/robots.txt`, `/sitemap.xml`, and `404`.

3. **`tests/platform-full.spec.mjs` (`pnpm run test:full`)** — deterministic two-user (`Owner` + `Editor`) full-stack Playwright E2E covering Cabinet, secrets, OAuth consent, MCP, custom palette deploy & server action secrets verification, Workbench notes & icon, prefabs, media staging/share/publish, live public verification, and multi-user RBAC.

4. **`tests/workbench-ui.spec.mjs` (`pnpm run test:ui`)** — extended UI coverage: Cabinet `/start` Russian flow, `/github` error screen, `1/1` quota limit reached UI, `/authorize` Deny branch, `/account` program key revoke + `401`, Workbench sidebar pin/fold/unfold & profile menu, Pages search/refresh/SEO/SSR/version history/2-click discard, Canvas inline toolbar/copy/paste/undo/redo/overlay delete/tree reorder/fullscreen/inspector toggle/Share preview link, Kits (`theme`, `themeSwitch`, `video`, `articleList`, `i18n`, `languages` + `/__mosetta__/translate`), Prefabs open fields/update/delete, Palettes docs playground & toggle, API tab, Scopes rename & page move, Roles edit & `ROLE_IN_USE` guard, People invitation revoke & member role update, and Floating Assistant drawer (`Meta/Ctrl+J`, fold/unfold, History, New chat).

5. **`tests/onboarding-agent.spec.mjs` (`pnpm run test:onboarding`)** — live `/start` interview wizard → `/workbench/assistant` AI turn → publish → incognito verification → cleanup.

6. **`tests/site-archive.spec.mjs` (`pnpm run test:archive`)** — stage-only browser downloads and validates ten archives, switches tabs during a download, then restores published and draft content, prefabs, media, scoped roles, palette preferences, and project memory into a new site. It revokes temporary keys and retires both sites.

7. **`tests/stage-fleet.spec.mjs` (`pnpm run test:fleet`)** — stage-only permanent fleet health suite verifying all 12 system projects (`platform`, `docs`, `landing`, `assistant`, `editor`, `media`, `telemetry`, `forge`, `experiments`, `ui-kit`, `blog-kit`, `i18n-kit`) for HTTP 200, clean browser logs, valid `/.well-known/mosetta-catalog.json` discovery, `index.json`, `manifest.json`, and `icon`/`cover` assets, plus authenticated `/workbench` sidebar tabs (`Media`, `Telemetry`, etc.) and `/workbench/media` + `/workbench/telemetry` views on `docs` and `landing`. Companion CLI `scripts/paletteSelfCheck.mjs` provides the same per-project check for post-deploy workflows in palette repositories.

## Authentication Setup

Save long-lived canary sessions (`LONG_SESSION_SUBJECTS` on `auth`) into `.auth/<target>-owner.json` and `.auth/<target>-editor.json` (or base64-encode them into GitHub Secrets `E2E_OWNER_STORAGE_B64` and `E2E_EDITOR_STORAGE_B64`):

```bash
cd tools/e2e-canary
pnpm install
E2E_TARGET=prod pnpm run auth:capture
```

## Run Isolation

By default stage runs share one owner with a one-site quota. Signed-in suites run sequentially.
The stage job checks the code served before and after the suites and warns about changes.
Each run records wall time and per-suite `durationMs` in `reports/stage-summary.json`.
Overlapping durations count only once toward wall time. Look for `[stage-step]` to find slow
Playwright steps by source file and line. API-only jobs need only Node.js.

### Stage account pool

After deploying the stage pool endpoints, initialize each stage by running the maintenance
workflow. Alternatively, with `E2E_SIGN_IN_SECRET` available in the environment, run the
following from `tools/e2e-canary`. Repeat for `stage-cf`.

```bash
E2E_TARGET=stage-vps node scripts/rotatePool.mjs
E2E_TARGET=stage-vps MOSETTA_E2E_POOL=1 E2E_SUITE=all node scripts/stageSuites.mjs
```

The scheduler leases one pair per signed-in suite. Lease requests fail closed, including
HTTP 409 for an unprepared or empty pool. A pooled test cannot use saved login state
or retire another run's leftover sites. The child receives only its own lease. The
scheduler returns it even if the child fails. An interrupted job relies on server expiry.
Do not pass a lease on the command line or store one in reports or secrets.

The HTTP latency probe runs first. The anonymous browser overlaps adapter parity.
Workbench, platform and archive checks then run concurrently in separate processes
with their own owner/editor pairs, one browser worker apiece. Per-suite HTML and JSON
reports live under `playwright-report/<suite>/` and `test-results/<suite>/`. The top-level
HTML index links the reports. Sanitize the entire report tree before uploading it.
Use a fresh checkout for each job. Production never uses this pool.

## Local Run

```bash
cd tools/e2e-canary

# Fast headless API smoke + latency profile (no Chromium required)
E2E_TARGET=prod pnpm run test:api-smoke

# Playwright UI suites
npx playwright install chromium
E2E_TARGET=prod pnpm run test:public
E2E_TARGET=prod pnpm run test:full
E2E_TARGET=prod pnpm run test:ui
E2E_TARGET=prod pnpm run test:onboarding
```

Set `E2E_TARGET=stage-cf` or `E2E_TARGET=stage-vps` to target staging. With the stage sign-in secret in `E2E_SIGN_IN_SECRET`, run `pnpm run test:archive` against either stage. For a local installation exposing Cabinet and the API, use `E2E_TARGET=local` with the local origins and sign-in credentials. Set `HEADED=1` to watch Chromium interactively.
