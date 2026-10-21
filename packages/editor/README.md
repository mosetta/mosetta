# @mosetta/editor

The visual editor of mosetta, itself an ordinary tile palette: the workbench (pages, prefabs, tile
palettes), the canvas with an isolated preview of the draft, the block picker, the page tree, the
settings inspector, undo, publishing — and the content API behind them, a server side of its own.

A site names it among its development libraries; the editor's pages are served at `/workbench`:

```json
{ "brand": "shop", "type": "library", "libraries": ["@mosetta/ui-kit-react"], "devLibraries": ["@mosetta/editor"] }
```
