# mosetta API

What a person does on the platform from a program — publishing code, and editing sites from an
assistant — on a Worker of its own (`api.mosetta.org`; stage: `api.mosetta.dev`). Publishing is
server actions of a tile palette the platform runs there.

## Publishing code

```
POST /v1/code/<target>/plan   JSON: the build's manifest  → the release plan, and the files to send
POST /v1/code/<target>/push   tar: release.json + files   → the release, done and recorded
Authorization: Bearer <platform token>
```

`mosetta push` does both: it describes the build in `dist/` (both tile host descriptors, every
file with its SHA-256, the commit it comes from), asks for the plan, and sends the files the plan
asks for. The platform checks every byte against the manifest, runs the release rules (a released
version never changes; the descriptors only grow; a descriptor is written over exactly the copy the
plan was made from; a fresh tile is the bytes its tile descriptor vouches for) and writes with keys
only it holds. Each
release leaves a record in the target's private store, `releases/<time>-<id>.json`: who, which
commit, what went up.

Where to push is configured in `.mosetta/publish.json` (written by `mosetta login` / `mosetta link`),
or passed directly via `MOSETTA_*` environment variables and CLI flags (`--cabinet`, `--api`, `--target-path`):

```json
{
  "targets": {
    "default": { "cabinet": "https://platform.mosetta.org", "api": "https://api.mosetta.org", "target": "platform" },
    "stage": { "cabinet": "https://platform.mosetta.dev", "api": "https://api.mosetta.dev", "target": "platform" }
  }
}
```

### A project's own tile palette

A project's code lives in a tile palette of its own: its package name matches the project's namespace
(or an explicit scoped npm name like `@acme/shop`), its target is `palettes/<package>`, and the
project's members publish into it. The first release makes the palette and attaches it to the project's
site — from then on the site takes tiles from it, after the platform's. A palette holds its own
package tiles only, every tile with its integrity, and no fragments (a project's fragments are its
content); any other build is refused.

```json
{
  "targets": {
    "default": { "cabinet": "https://platform.mosetta.org", "api": "https://api.mosetta.org", "target": "palettes/acme", "project": "acme" }
  }
}
```

A build in the platform's build container goes to `POST /v1/builds/palettes/<package>` — a container
per palette.

### A palette whose sources the platform keeps

A palette written on the platform (by an assistant, say) keeps its sources here: a line of
snapshots, each the whole palette — tiles, `package.json`, its lock. The same
publishers read, write and release them:

```
GET  /v1/palettes/<package>/sources  → {snapshot, files} — a new palette's template while there is none
POST /v1/palettes/<package>/sources  {"base": <the snapshot read>, "write": {"<path>": "<text>"}, "remove": ["<path>"]}
                                     → the new snapshot; 409 when somebody wrote meanwhile
POST /v1/palettes/<package>/check    → the last snapshot built as a release would build it, nothing kept
POST /v1/palettes/<package>/release  → the last snapshot built and released as the next patch
POST /v1/palettes/<package>/draft    → the last snapshot built as a draft — at the next version, kept apart
```

A check is how an author — or an assistant between two edits — learns whether the sources build: it
installs, checks types and builds exactly as a release does, and answers `200` or `422` with the
step it stopped at, what it said and how long each step took. It writes no files, spends no version
and leaves no trace.

A release builds the snapshot in the palette's build container the way a developer builds it: its
dependencies installed by its lock from the package registry, its types checked, the palette built
by the `@mosetta/build` its lock names. A build that fails answers `422` with the step it stopped
at and what it said; otherwise the build is released with the same rules as `mosetta push`, and the
version and the lock it settled on are kept as a snapshot of their own. A new palette starts on the
framework the platform's pages run.

### Drafts

A draft is a build of a palette that is no release: built like the next release, at its version,
but kept in the palette's pool of drafts (`drafts/<n>/` beside its code) instead of its catalogs.
The site does not change, no version is spent, and a page naming a draft's block cannot be published
until that version is released. A palette keeps its last 10 drafts; the next one takes the oldest's
place. A draft comes from the platform's build (`POST /v1/palettes/<package>/draft`) or from a
developer's own (`mosetta push --draft`, `POST /v1/code/palettes/<package>/draft` with the whole
build); `POST /v1/code/palettes/<package>/drafts` lists them.

A draft can say what it is for (`note`). A draft's answer carries `look`: a link to the site with
every block of the draft, which works for anybody who has it, for a week — nobody signs in. What a
tab shows is its address: `?previewOverride=acme.card:12` (the block `card` from draft #12; several
comma-separated; `acme:12` — every block of the draft), kept as the tab moves about the site; two
tabs side by side can show two drafts. The link's key lets the browser look at the site with any
of its drafts, and the page's corner menu switches them. An editor makes such a link through
`POST /__mosetta__/preview/share` with `"previewOverride"`. Such pages are never cached.

Who pushes is a platform token: `mosetta login [--target stage]` signs the CLI in by a code approved
in the browser; CI passes one in `MOSETTA_TOKEN` (made under Access tokens in the cabinet).

## Editing sites from an assistant (MCP)

`/mcp` is a Model Context Protocol server (Streamable HTTP, stateless): an assistant edits the
sites a person may edit, as that person. Add it to Claude Code with a platform token:

```
claude mcp add --transport http mosetta https://api.mosetta.org/mcp --header "Authorization: Bearer mst_…"
```

The tools work the way the editor does — a page is changed in a draft, shown by its preview link
and published only when asked. A change is one step of the draft's history: Undo in the workbench
takes back an assistant's edit like any other. The preview links the tools hand out work for a day
without signing in; `share_preview` makes one for somebody who does not edit the site.


| tool | what it does |
|---|---|
| `list_sites` | the person's sites, their addresses and namespaces |
| `list_pages` | pages (or prefabs) of a site: live revision, route, open drafts and their `seq` |
| `read_page` | a live page, a published revision, or a draft (with its `seq`) as an outline: a block a line, references shown with the words they lead to and where those are kept; `full` for the whole document |
| `read_node` | one block whole, its references resolved |
| `list_blocks` | blocks, page roots and prefabs the site may place, latest versions only |
| `create_page` | a new page as its first draft, on the site's page root |
| `create_prefab` | a new prefab — blocks placed on many pages — as its first draft, with its open fields (what each placement sets for itself) |
| `create_draft` | a draft of an existing page, from its live (or another published) revision |
| `edit_draft` | changes a draft by operations on blocks by id (set a setting by path, insert, remove, move, meta, route; a prefab's open fields), all or none; names the `seq` it read and is refused over a newer save |
| `save_draft` | replaces a draft's page whole — for a new layout of a small page |
| `share_preview` | a link that shows a draft to anybody who opens it, without signing in, for up to a week |
| `publish_page` | makes a draft the live page |
| `discard_draft` | throws a draft away |
| `list_media` | readable saved files in a project, optionally filtered by SHA-256 |
| `read_media` | reads a saved file by its resource ID and incarnation |
| `complete_media` | verifies an upload and returns a private project reference for block settings |
| `publish_media` | releases a saved file to the public CDN with the caller's publication permission |
| `media_upload_url` | a signed address to PUT an image or a video to |
| `upload_media_from_url` | copies an image from a public address into the site's media |
| `read_code` | the site's own tile palette: its files, or their lines by ranges, numbered |
| `search_code` | lines of the palette a regular expression matches, as `file:line` |
| `edit_code` | exact-text edits, whole files, removals — one snapshot over the one read |
| `check_code` | builds the palette as a release would and keeps nothing: ok, or where it stopped and why |
| `build_draft` | builds the palette as a draft: no version spent, the site unchanged; answers the draft's number and a link to look at the site with its blocks |
| `release_code` | releases the palette as its next version |
| `read_package` | a package from the npm registry at the version the palette names — the framework's guide (`@mosetta/react`, `AUTHORING.md`), the UI kit's blocks |
| `call_action` | calls a server action of the site's own tile as the person |

The tools hold no rights of their own: every call goes to the site's host with the caller's token,
and the site's own gate admits its editors only — the same check the workbench passes in a
browser. The token never reaches any tile code; the site's code gets only who calls.

## The Worker around it

`packages/cloudflare/src/apiWorker.ts` runs this tile palette and keeps what its code must not hold:

- **who calls** — a platform token, checked against the registry (no cookie is read on this host);
- **where they may publish** — the target in the address against who publishes there, read from
  the registry: the platform's own targets — the owners of the platform's own project (the
  cabinet's); a project's palette — the members of that project;
- **the keys** — the targets' stores are granted to this palette's actions only, as
  capabilities (`<target>:public-code`, `<target>:private-code`); a project palette's stores are
  granted to the one request that publishes into it; the code never sees a key;
- **the way to the sites** — the platform's Worker as a service binding (`PLATFORM`), the
  projects' domain (`PROJECTS_DOMAIN`) and where the platform's public tiles lie — the editor among
  them (`PLATFORM_CODE`), for `/mcp`.

The API does not publish itself: its own code lives in a bucket of its own and is deployed by the
operator with `mosetta deploy` (`.mosetta/providers.json`, see `providers.example.json`), never
through the API.

Secrets of the Worker, put with the other Workers' by `node tools/platform/secrets.mjs
[--target stage]` from the platform's store layout (`tools/platform/layout.mjs`) and its keys:

- `PROVIDERS` — the API's own stores (its own bucket), read only;
- `PUBLISH_TARGETS` — the code buckets it publishes into, with the one key that writes code; under
  `palettes`, the stores of every project's code box, `{subdomain}` standing
  for the package name (see `publish-targets.example.json`).
