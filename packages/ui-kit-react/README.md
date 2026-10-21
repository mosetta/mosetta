# @mosetta/ui-kit-react

The `mosetta-ui` tile palette — the everyday blocks of a page: text, headings, images and video,
buttons and links, lists and tables, cards, sections and columns, themes and a dock layout.

Each block is a tile with its component and editor sides and a settings schema; the palette is
built and released like any other (`mosetta build`), and a site takes it by naming it in its
`mosetta.json`:

```json
{ "brand": "shop", "type": "library", "libraries": ["@mosetta/ui-kit-react"] }
```

The blocks are styled from outside through the styler: a page's theme gives them colours, fonts
and corner radius as CSS variables.
