# distrojs platform distribution

The code every project of the platform's shared Worker runs: the UI kits, the blog kit, i18n and
the editor. It has no modules or pages of its own — a project's pages live in its own content and
reference these modules.

- `distrojs build` + `distrojs deploy` put the distribution into the platform's code stores
  (`.distrojs/providers.json`, see `providers.example.json`).
- `wrangler deploy` deploys the shared Worker (`wrangler.jsonc`), which serves `<site>.mosetta.app`
  for every project in the platform registry. Its store template (`PLATFORM_PROVIDERS`, see
  `platform-stores.example.json`) names the shared stores; `{projectId}` and `{contentPrefix}` are
  filled in from each project's record.
