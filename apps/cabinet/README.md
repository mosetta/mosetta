# mosetta cabinet

The platform's own cabinet: a signed-in person's sites, a new one, a site's settings, access tokens
and the CLI's sign-in. It is two things:

- **The site `cabinet`** — a site of the platform's own (`cabinet.mosetta.app`), made like any site:
  its pages are blocks of this palette (`cabinet`, `tiles/…`), edited in its own workbench
  (`cabinet.mosetta.app/workbench`). `tools/cabinet/compose.mjs` lays the pages out; the palette is
  released with `mosetta push --root apps/cabinet`.
- **The cabinet's Worker** (`platform.mosetta.org`) in front of it: only the CLI's two session-less
  sign-in calls stay the Worker's own;
  GitHub's addresses of the platform's app (`/__mosetta__/github/<step>`) only lead to this site's
  page `/github/<step>`, and a site's secrets (`/__mosetta__/sites/<name>/secrets`) are that site's
  own host's word, the person vouched for on the way — the cabinet never holds the root key; every other address is the site's. A call of
  the site's actions goes with the person the Worker vouches for: the platform gives the site a key of
  its own for them, never the platform's session.

## Server code

The platform's registry — projects, members, tokens, secrets, resources, journal — is this project's
own database (`DATABASE_TOKEN`), the one the Workers read as well; its schema is `@mosetta/tenancy`'s
migrations.

- `tiles/projects/projects.server.ts` — the person's account (`myAccount`: their sites, how many they
  may make, the platform's palettes), read from that database as any project on the platform reads a
  database of its own, and making and removing a site (`createSite`, `removeSite`): the record in the
  registry and the template's content copied into the new project's folder with the platform's store
  template from this project's secrets. A site made or removed asks the account again by itself (the
  actions invalidate its tag).
- `tiles/site/site.server.ts` — a site's icon (`siteIcon`): a picture copied in from an address, one
  drawn by a model, or none; kept in the site's media. A module of its own, so the model's SDK rides
  only there.

- `tiles/start/start.server.ts` — moving a site in: the interview's steps (`scout`, a look at the old
  site — `look`, the person's words said aloud — `transcribe`, the model's `nextQuestion`,
  `understand`, `plan`; the browser and the speech model are Cloudflare's, over its REST API) and the new site made with the person's words riding along
  (`moveIn`: its record and the template's content, its repository and old address left in its
  content for the site's own memory to link — the editor's memory module — its first notes, the task
  waiting for its workbench, its icon). The page awaits each step
  (`useServerActionCall`). The words themselves are in `moveInLogic.ts` and `siteIconLogic.ts`,
  tested apart.

- `tiles/github/github.server.ts` — connecting GitHub: whether the platform's app is there and the
  person installed it (`githubStatus`), the repositories it reads for them (`githubRepositories`), and
  the steps (`githubGo` — to GitHub's authorize or install page with a signed state, `githubDone` —
  back from it, the installations GitHub lists for the person's own token kept). The page
  `/github/<step>` walks them; the words are in `githubLogic.ts`.

The secrets these read (scope `/cabinet`): `PLATFORM_PROVIDERS` (the store template, a secret),
`ANTHROPIC_API_KEY` (a secret; or `OPENROUTER_API_KEY` for a model named with a slash), settings
`TEMPLATE_PROJECT`, `NEWCOMER_PROJECT_LIMIT`, `ICON_MODEL` (default `claude-sonnet-5-5`),
`INTERVIEW_MODEL` (default `claude-haiku-5-5`); for GitHub — secrets `GITHUB_APP_PRIVATE_KEY` (PKCS#8),
`GITHUB_APP_CLIENT_SECRET`, `GITHUB_STATE_SECRET`, settings `GITHUB_APP_ID`, `GITHUB_APP_SLUG`,
`GITHUB_APP_CLIENT_ID`, `GITHUB_CALLBACK_URL`; for a look and dictation — secret `CLOUDFLARE_API_TOKEN`
(Browser Rendering: Edit, Workers AI: Read), setting `CLOUDFLARE_ACCOUNT_ID`.
- `tiles/registry/registry.server.ts` — `importRegistry`: fills the database once from an export of
  the registry's former home (the schema's steps, then the rows, in one transaction); for the
  project's editors. `tools/platform/registryCopy.mjs` drives it.
- `tiles/access/access.server.ts` — a person's access from programs: their tokens (`listTokens`,
  `createToken`, `revokeToken`) and the CLI's sign-in they allow by its code (`signInAsked`,
  `approveSignIn`), over tenancy's `SqlAccess`; the tokens and `/cli/<code>` pages call them. The
  Worker keeps only the CLI's two session-less calls (`POST /__mosetta__/sign-in`, `/poll`).

`pages/` holds the pages of the cabinet as it was before it became a site (its own host); they are the
source `compose.mjs` takes routes and head words from.
