# @mosetta/ui

The base CSS of mosetta's blocks: prefix-scoped primitives (typography, buttons, inputs, forms,
cards, stacks, inline fields, the styler's classes) and the theme's CSS variables. Each sheet is its
own entry (`@mosetta/ui/button.css`, …), so a block brings only the sheets it uses.

Use `ThemeProvider` from `@mosetta/ui/theme` inside a tile to apply theme settings to its
children. It handles server-side CSS, browser preferences, and the editor's temporary choice.
For custom dock layouts, `@mosetta/ui/dock` pairs authored children with their panel IDs
(`useDockChildren`), scopes tab handles (`DockScope`), and renders dynamic tabs
(`DockComponent`). `useDockQuery` returns a lazy query store accessor that returns null in preview.

`HelpPopover` from `@mosetta/ui` (with `@mosetta/ui/base.css` and `@mosetta/ui/help-popover.css`) is a
`?` help point set beside the heading of a concept, not inside it. A click, a tap, Enter or Space open
two lines (`summary`) and a `Read guide →` link (`href`, opened in a new tab); Escape or Tab closes the
panel and returns focus to the button. The panel follows the theme set around the button and stays
inside the viewport. Pass the module's scope class in `scopeClassName`, as for `Modal`.

### Console and Workbench primitives

Each console primitive ships its own `.dui-*` CSS slice driven by NovaContour theme tokens
(`@mosetta/ui/platform-theme.css`) with zero raw colors and zero browser `outline` boxes:

- **Controls:** `IconButton` (`./icon-button.css`), `SearchInput` (`./search-input.css`), `Switch`
  (`./switch.css`), `Checkbox` (`./checkbox.css`), `FieldRow` (`./field-row.css`).
- **Screen structure:** `PageHeader` (`./page-header.css`, with optional `HelpPopover` via `help`),
  `SectionCard` (`./section-card.css`), `EmptyState` (`./empty-state.css`), `LoadingSkeleton`
  (`./loading-skeleton.css`).
- **Status and data:** `Badge` and `StatusPill` (`./badge.css`), `Tabs`, `TabPanel`, and
  `SegmentedControl` (`./tabs.css`), `DataTable` (`./data-table.css`), `CopyButton`
  (`./copy-button.css`).
- **Dialogs:** `Modal` (`size`: `'sm' | 'md' | 'lg'`, viewport-bounded flex layout with pinned
  header/footer and scrollable body) and `ConfirmDialog` (`./dialog.css`).
