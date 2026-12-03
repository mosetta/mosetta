# @mosetta/ui-kit-react

The `@mosetta/ui-kit-react` tile palette — the everyday blocks of a page: text, headings, images and video,
buttons and links, lists and tables, cards, sections and columns, themes and a dock layout.

Each block is a tile with its component and editor sides and a settings schema; the palette is
built and released like any other (`mosetta build`), and a site takes it automatically from its
`package.json` `dependencies`:

```json
{
  "name": "shop",
  "mosetta": {},
  "dependencies": {
    "@mosetta/ui-kit-react": "^0.0.9"
  }
}
```

The blocks are styled from outside through the styler: a page's theme gives them colours, fonts
and corner radius as CSS variables.
