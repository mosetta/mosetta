# mosetta platform tile palette

The pinned UI, blog and i18n palettes come from npm. Publish each new kit from its own repository before updating this project.

The code every project of the platform's shared Worker runs: the UI kits, the blog kit, i18n and
the editor. It has no tiles or pages of its own — a project's blueprints live in its own content and
reference these tiles.

- `mosetta build` + `mosetta deploy` put the palette into the platform's tile host
  (`.mosetta/providers.json`, see `providers.example.json`).
- `pnpm exec wrangler deploy --config deploy/cloudflare/platform.wrangler.jsonc --keep-vars` deploys
  the shared Worker, which serves `<site>.mosetta.app`
  for every project in the platform registry. Its store template (`PLATFORM_PROVIDERS`, see
  `platform-stores.example.json`) names the shared stores; `{projectId}` and `{contentPrefix}` are
  filled in from each project's record.
