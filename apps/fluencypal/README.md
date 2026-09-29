# FluencyPal blog

The FluencyPal blog is a project of the mosetta platform: `fluencypal.mosetta.app`, served by the
platform's shared Worker on the platform's code, its pages published under the client's own
domain (`https://www.fluencypal.com`, the project's public origin in the registry) through the
client's rewrites. Nothing is deployed for it; its content lives in the project's folder of the
platform's content bucket, its uploads in the project's media folder on the CDN.

This folder is the project's **local copy for development**: the same pages as seeds, built on the
same kits the platform ships (`mosetta.json` names them) — `pnpm dev` runs it with the workbench at
`/workbench`.

- `pages/home`, `pages/blog`, `pages/blogLayout` — the blog's pages and its live frame.
- `pages/workbench` — the frozen workbench page: one live reference to the editor's workbench prefab.
- `prefabs/` — templates for the palette.
