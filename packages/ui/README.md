# @mosetta/ui

The base CSS of mosetta's blocks: prefix-scoped primitives (typography, buttons, inputs, forms,
cards, stacks, inline fields, the styler's classes) and the theme's CSS variables. Each sheet is its
own entry (`@mosetta/ui/button.css`, …), so a block brings only the sheets it uses.

Use `ThemeProvider` from `@mosetta/ui/theme` inside a tile to apply theme settings to its
children. It handles server-side CSS, browser preferences, and the editor's temporary choice.
For custom dock layouts, `@mosetta/ui/dock` pairs authored children with their panel IDs
(`useDockChildren`), scopes tab handles (`DockScope`), and renders dynamic tabs
(`DockComponent`). `useDockQuery` returns a lazy query store accessor that returns null in preview.
