# @mosetta/content

> **Internal host seam (except `@mosetta/content/i18n`):** The root entry and host subpaths are internal platform/editor seams without semver guarantees for external tile authors. Only `@mosetta/content/i18n` is part of the frozen public Author SDK.

The content domain of mosetta: blueprints (pages and prefabs as JSON trees), their drafts and
revisions, the schemas they are checked against, the editing session, published markers and the
site's manifest of roots, translations (the i18n value references), media addresses and article
lists. Shared by the editor, the factory and the tools that write content.
