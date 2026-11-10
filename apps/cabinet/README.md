# mosetta cabinet

The platform's own cabinet: a signed-in person's sites, a new one, a site's settings, access tokens
and the CLI's sign-in. It is two things:

- **The site `cabinet`** — a site of the platform's own (`cabinet.mosetta.app`), made like any site:
  its pages are blocks of this palette (`cabinet`, `tiles/…`), edited in its own workbench
  (`cabinet.mosetta.app/workbench`). `tools/cabinet/compose.mjs` lays the pages out; the palette is
  released with `mosetta push --root apps/cabinet`.
- **The cabinet's Worker** (`platform.mosetta.org`) in front of it: the cabinet's endpoints — the
  person's projects (`/__mosetta__/projects`), tokens, the CLI's and GitHub's sign-in, the interview —
  stay the Worker's, under the platform domain's session; every other address is the site's. A call of
  the site's actions goes with the person the Worker vouches for: the platform gives the site a key of
  its own for them, never the platform's session.

## Server code

The platform's registry — projects, members, tokens, secrets, resources, journal — is this project's
own database (`DATABASE_TOKEN`), the one the Workers read as well; its schema is `@mosetta/tenancy`'s
migrations.

- `tiles/projects/projects.server.ts` — the person's sites (`mySites`), read from that database as any
  project on the platform reads a database of its own, and making and removing one (`createSite`,
  `removeSite`): the record in the registry and the template's content copied into the new project's
  folder with the platform's store template from this project's secrets — `PLATFORM_PROVIDERS` (the
  template, a secret), `TEMPLATE_PROJECT` and `NEWCOMER_PROJECT_LIMIT` (settings), scope
  `/cabinet/projects`. Without the tables (a registry not moved in) the list of sites is the one the
  Worker answers.
- `tiles/registry/registry.server.ts` — `importRegistry`: fills the database once from an export of
  the registry's former home (the schema's steps, then the rows, in one transaction); for the
  project's editors. `tools/platform/registryCopy.mjs` drives it.
- `tiles/access/access.server.ts` — a person's access from programs: their tokens (`listTokens`,
  `createToken`, `revokeToken`) and the CLI's sign-in they allow by its code (`signInAsked`,
  `approveSignIn`), over tenancy's `SqlAccess`; the tokens and `/cli/<code>` pages call them. The
  Worker keeps only the CLI's two session-less calls (`POST /__mosetta__/sign-in`, `/poll`).

`pages/` holds the pages of the cabinet as it was before it became a site (its own host); they are the
source `compose.mjs` takes routes and head words from.
