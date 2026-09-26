// The editor-form look dictionary: the SINGLE source of dui:* classes for editor facets —
// the tailwind scan for '@distrojs/ui/form.css' runs over THIS file. A new class in the
// editor goes here first, otherwise the utility misses the slice and the look silently breaks
// (the invariant is held by uiKitE2E: every dui:* class in ui-kit sources must be covered by css).
// Leftover: migrate editor facets from hand-written class strings to these presets.
export const editorForm = {
  /** a horizontal form row: label + control */
  row: 'dui:flex dui:items-center dui:gap-2',
  /** a text field/select in a settings form */
  field: 'dui:flex dui:h-9 dui:w-full dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-3 dui:text-sm',
  /** a select in a settings form: the field, with room on the right for the chevron */
  select: 'dui:flex dui:h-9 dui:w-full dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:pl-3 dui:pr-9 dui:text-sm',
  /** a small secondary button in a settings form (upload, pick, …) */
  button: 'dui:inline-flex dui:h-8 dui:items-center dui:rounded-md dui:border dui:border-input dui:px-3 dui:text-sm dui:hover:bg-accent',
  /** a control that exists for the script, not the eye (a hidden file input) */
  hidden: 'dui:hidden',
} as const;
