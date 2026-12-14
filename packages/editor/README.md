# @mosetta/editor

The visual editor of mosetta, itself an ordinary tile palette: the workbench (pages, prefabs, tile
palettes), the canvas with an isolated preview of the draft, the block picker, the page tree, the
settings inspector, undo, publishing — and the content API behind them, a server side of its own.
The canvas preview has a viewport switch: Desktop (as wide as the canvas), Tablet (768px) or Mobile
(390px). The page is rendered at that real width, so its own media queries answer as they would on
the device, and the inspector's frames stay on the blocks; the choice is remembered in the browser.
Beside the content it keeps the site's memory (its `memory` server module): the site's notes and each
person's conversations with the assistant in the site's content, and what the site links from outside
(its repository, the site it moved from) and its journal of changes in the site's own database — the
host needs to grant a database for those two.

A site includes it in `package.json` `devDependencies` (auto-discovered in `dev` mode); the editor's pages are served at `/workbench`:

```json
{
  "name": "shop",
  "mosetta": {},
  "dependencies": { "@mosetta/ui-kit-react": "^0.0.9" },
  "devDependencies": { "@mosetta/editor": "^0.0.96" }
}
```

When the host declares the `scopes` capability, the workbench offers a Scopes page and a scope
selector. Each scope has its own settings page. Creation requires project-wide `scopes.create`;
changing its title or description requires `scopes.manage` in that scope. Creating a scope does
not assign a role or give its creator additional content access.

The selected scope filters page, prefab and API lists and supplies the target for new resources.
Common is the initial selection. Navigation preserves an explicit selection; opening an existing
document never moves it into that scope. Published prefabs remain available for reuse across scopes.
If scope settings or access changed while a form was open, reload its current state before saving.

When the host declares the `members` capability, People and Roles have separate lists and settings
pages. Roles define capabilities and may include other whole roles; their editor previews the
resulting capabilities and blocks circular inclusions. Assigning a role gives its complete
definition, independently of the selected resource scope. Open forms keep the revision they
displayed during background refreshes; a conflict requires an explicit reload before another
change. The system Owner definition is protected, and a project must retain a human with universal
access.
