# playground

A local app on the same kits the platform ships (the UI kit, the editor, the blog kit, the i18n
kit), for developing and trying blocks, pages and the editor. It has no code of its own and is
deployed nowhere: its pages are example seeds, built on the editor's root and fallback like any
project of the platform.

```bash
pnpm --dir apps/playground dev
```

The workbench is at `/workbench`.

- `pages/home`, `pages/blog`, `pages/blogLayout` — example pages and the blog's live frame.
- `pages/workbench` — the frozen workbench page: one live reference to the editor's workbench prefab.
- `config.json` — the example's languages.
