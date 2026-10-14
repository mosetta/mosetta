# mosetta API

What a person does on the platform from a program — today, publishing code — as server actions of
a distribution the platform runs on a Worker of its own (`api.mosetta.org`; stage: `api.mosetta.dev`).

## Publishing code

```
POST /v1/code/<target>/plan   JSON: the build's manifest  → the release plan, and the files to send
POST /v1/code/<target>/push   tar: release.json + files   → the release, done and recorded
Authorization: Bearer <platform token>
```

`mosetta push` does both: it describes the build in `dist/` (both catalogs, every file with its
SHA-256, the commit it comes from), asks for the plan, and sends the files the plan asks for. The
platform checks every byte against the manifest, runs the release rules (a released version never
changes; the catalogs only grow; a catalog is written over exactly the copy the plan was made from;
a fresh module is the bytes its catalog entry vouches for) and writes with keys only it holds. Each
release leaves a record in the target's private store, `releases/<time>-<id>.json`: who, which
commit, what went up.

Where to push is the app's `publish` entry in its `mosetta.json`:

```json
"publish": {
  "default": { "cabinet": "https://mosetta.org", "api": "https://api.mosetta.org", "target": "platform" },
  "stage": { "cabinet": "https://mosetta.dev", "api": "https://api.mosetta.dev", "target": "platform" }
}
```

Who pushes is a platform token: `mosetta login [--target stage]` signs the CLI in by a code approved
in the browser; CI passes one in `MOSETTA_TOKEN` (made under Access tokens in the cabinet).

## The Worker around it

`packages/cloudflare/src/apiWorker.ts` runs this distribution and keeps what its code must not hold:

- **who calls** — a platform token, checked against the registry (no cookie is read on this host);
- **where they may publish** — the target in the address against its publishers;
- **the keys** — the targets' stores are granted to this distribution's actions only, as
  capabilities (`<target>:public-code`, `<target>:private-code`); the code never sees a key.

The API does not publish itself: its own code lives in a bucket of its own and is deployed by the
operator with `mosetta deploy` (`.mosetta/providers.json`, see `providers.example.json`), never
through the API.

Secrets of the Worker, put with the other Workers' by `node tools/platform/secrets.mjs
[--target stage]` from the platform's store layout (`tools/platform/layout.mjs`) and its keys:

- `PROVIDERS` — the API's own stores (its own bucket), read only;
- `PUBLISH_TARGETS` — the code buckets it publishes into, with the one key that writes code, and
  their publishers (see `publish-targets.example.json`);
- `ALLOWED_IPS` — on stage, the addresses the installation serves (set once, kept).
