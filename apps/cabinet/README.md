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

`tiles/projects/projects.server.ts` — the person's sites, read from the platform's registry with the
project's own secrets, as any project on the platform reads a database of its own:

| Name | Where | What |
|---|---|---|
| `REGISTRY_TOKEN` | secret, `/cabinet/projects` | a Cloudflare API token that reads D1 |
| `REGISTRY_ACCOUNT` | setting, `/cabinet/projects` | the Cloudflare account's id |
| `REGISTRY_DATABASE` | setting, `/cabinet/projects` | the registry's database id |

Without them the list of sites is the one the Worker answers. They are set on the site's Secrets tab,
or from the command line without reading the value — `mosetta secret put REGISTRY_TOKEN --site cabinet
--tile projects < file` (a setting: `--setting`).

`pages/` holds the pages of the cabinet as it was before it became a site (its own host); they are the
source `compose.mjs` takes routes and head words from.
