# @distrojs/i18n-kit

The `distrojs-i18n` distributive: one block, **i18n** — a page's words in every language the
project serves.

- Place it in the root of a page (a layout carries its own, for its own words). It draws nothing.
- Other blocks' settings **reference** its values instead of holding a literal:
  `"text": { "$ref": "i18n/t3" }`. A block declares which of its settings may do that
  (`bindable`); the ui-kit's texts, headings, list items, quotes, buttons, image alts and cards do.
- On a page the references read in the request's language (`/ru/blog/…` → Russian), falling back
  to the original where a translation is missing. Each visitor's page carries only their language
  and the original, not every language the block stores.
- In the editor a language switch sits in the canvas corner: with a language chosen, the settings
  forms show and write that language, and the preview shows it. Editing a text in the original
  language drops its translations — they no longer say the same thing.
- The block's form has **Translate**: every translatable text on the page gets linked to the
  block, and the missing languages are filled by the host's translator (`/__distrojs__/translate`).

The languages come from the project's content config (`config.json`: `languages`,
`defaultLanguage`), the same list the router uses to recognise a language in the address.
