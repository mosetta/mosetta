# @mosetta/editor

The visual editor of mosetta, itself an ordinary tile palette: the workbench (pages, prefabs, tile
palettes), the canvas with an isolated preview of the draft, the block picker, the page tree, the
settings inspector, undo, publishing — and the content API behind them, a server side of its own.
Beside the content it keeps the site's memory (its `memory` server module): the site's notes and each
person's conversations with the assistant in the site's content, and what the site links from outside
(its repository, the site it moved from) and its journal of changes in the site's own database — the
host needs to grant a database for those two.

A site names it among its development libraries; the editor's pages are served at `/workbench`:

```json
{ "brand": "shop", "type": "library", "libraries": ["@mosetta/ui-kit-react"], "devLibraries": ["@mosetta/editor"] }
```

When the host declares the `scopes` capability, the workbench offers a Scopes page and a scope
selector. Each scope has its own settings page. Creation requires project-wide `scopes.create`;
changing its title or description requires `scopes.manage` in that scope. Creating a scope does
not assign a role or give its creator additional content access.

The selected scope filters page, prefab and API lists and supplies the target for new resources.
Common is the initial selection. Navigation preserves an explicit selection; opening an existing
document never moves it into that scope. Published prefabs remain available for reuse across scopes.
If scope settings or access changed while a form was open, reload its current state before saving.
