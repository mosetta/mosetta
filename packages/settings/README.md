# @mosetta/settings

A block's node keeps what makes it this heading or that card in `settings`. A block may describe
those settings once, as a schema beside it — then its tile descriptor says what the block takes: what each
setting does and which values it allows. An assistant reads it before it writes a block, settings
are checked against it where they are written, and a person reading the descriptor learns the block
without opening its code.

## The schema

The schema is `<name>.settings.ts` in the block's folder, next to `<name>.component.tsx`, written
with `@mosetta/settings` (zod 4 underneath) and exporting `settings`:

```ts
// tiles/heading/heading.settings.ts
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { HEADING_PARTS } from './headingCommon';
import type { IHeadingSettings } from './headingCommon';

export const settings = settingsOf<IHeadingSettings>()(z.object({
  text: bindable(z.string().describe('the heading\'s words, with the inline marks of a text: **bold**, *italic*, `code`, [link](url)')),
  level: z.literal([1, 2, 3, 4]).describe('1 — the page\'s title (one per page), 2 — a section, 3 and 4 — smaller parts'),
  styles: styles(HEADING_PARTS).optional(),
}).describe('A heading: one line of words at one of four levels'));
```

| helper | what it is for |
|---|---|
| `settingsOf<T>()(schema)` | ties the schema to the block's settings type: a schema that says otherwise than `T` does not compile, so the two cannot drift |
| `bindable(schema)` | a setting that may hold a reference to a value a provider block keeps — a translation — instead of the value itself (`{"$ref": "i18n/t51"}`); mark exactly the settings the component lists in `bindable` |
| `styles(parts)` | the `styles` setting of a block with parts its users may restyle: part → state (`base`, `hover`, `mobile`, `current`) → CSS declarations from the platform's vocabulary |
| `.describe('…')` | what a setting is, in words: say what it controls, its format, an example — the schema is read by people and by models |

The block's settings type stays where it is (`<name>Common.ts`) and its component reads settings as
before: the schema is never shipped to a page — nothing a visitor loads imports it.

## What the build does with it

`mosetta build` runs the schema at build time and puts its JSON Schema into the block's tile
descriptor (`settings`) and its tile host's descriptor. Where the build runs no code — a build in a factory line — the
descriptors go without schemas and says so in the build's log; the block works the same.

## Checking settings

`@mosetta/settings/check` checks settings against a block's JSON Schema with no zod:

```ts
import { checkSettings } from '@mosetta/settings/check';

checkSettings(entry.settings, { text: 'Hi', level: 5, badge: 'New' });
// [{ path: 'level', message: 'must be one of 1, 2, 3, 4, not 5' },
//  { path: 'badge', message: 'is no setting here — there are: text, level, styles' }]
```

An empty list means the settings fit. A bindable setting holding a reference fits whatever the
reference leads to.
