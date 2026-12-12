# Writing tiles

What a block of a mosetta site is made of, and the rules it lives by. Written for whoever writes one
— a developer, or an assistant writing a project's own blocks.

## A tile palette

A tile palette is an npm package: `package.json` (`name`, `version`, `exports`, `mosetta`), `tsconfig.json`
and `tiles/`. A tile is a folder under `tiles/`; its files are its **sides**:

```
tiles/greeting/greeting.component.tsx   what the visitor sees (required)
tiles/greeting/greeting.settings.ts     what its settings are — a schema (strongly advised)
tiles/greeting/greeting.editor.tsx      its settings form in the editor (optional)
tiles/greeting/greeting.server.ts       its server actions (optional)
tiles/greeting/greeting.icon.svg        its icon in the block picker (optional)
tiles/greeting/greetingCommon.ts        what the sides share: types, tokens, constants (any name)
tiles/greeting/greeting.styles.css      its own stylesheet, imported by the component (any name)
```

A tile's full id is `<pkg>@<ver>/<tile>/<facet>` (blueprint reference `<pkg>@<ver>/<tile>`). A page names blocks by full id, so a
released version never changes: a change is a new version, and a page takes it when its author
updates the block. The tile's name is its folder's name: letters and digits, starting with a letter
(`greeting`, `bookingForm`).

## The component side

```tsx
import { defineComponentSide, useChildren, useSettings, useStyler } from '@mosetta/react';
import type { IGreetingSettings } from './greetingCommon';
import './greeting.styles.css';

export default defineComponentSide<IGreetingSettings>({
  Component() {
    const styler = useStyler();
    const { text, tone } = useSettings<IGreetingSettings>();
    return (
      <section {...styler.part('root')} className={`greeting greeting--${tone}`}>
        <h2 {...styler.part('title')}>{text}</h2>
        {useChildren({ max: 'many' })}
      </section>
    );
  },
  defaultSettings() {
    return { text: 'Hello', tone: 'warm' };
  },
});
```

- **Settings** are the node's data, filled in the editor. `defaultSettings()` is copied into a node
  when it is placed — the runtime never merges defaults later, so give every field a default, and
  read fields defensively (a node saved by an older version may lack a newer field).
- **Children**: a block holds other blocks only where it calls `useChildren`. `max` says how many fit
  (`1`, `3`, `'many'`); a named slot (`useChildren({ slot: 'footer', max: 'many' })`) is a second place.
  A block that calls none holds nothing.
- **Styling**: `useStyler().part('<name>')` lets the page's author restyle a part from the editor
  (declare the parts and accept them in the settings schema with `styles(PARTS)`). Use the theme's
  CSS variables for colours and fonts so the block follows the site's theme. Import your own CSS file;
  the build ships it with the tile.
- **Translatable text**: `bindable: { text: 'text' }` in the definition lets a setting hold a reference
  to a translation (`{"$ref": "i18n/<key>"}`) instead of the words; `useSettings` gives the words in
  the visitor's language.
- **Other hooks** (from `@mosetta/react`): `useRoute`, `useRouteParam`, `useHref`, `useHrefBuilder`,
  `useIsCurrent`, `Link` (moves without reloading), `useLanguages`, `useTheme`, `useAddToHead`,
  `useMediaSource`, `useShippedSettings`, `useIsPreviewMode`, `usePreviewType`. Editor-facet hooks
  (`useSettingsDraft`, `useSettingsBinding`, `useRawSettings`, `useMediaUpload`, `useThemeVariables`,
  `useProjectConfig`, `useProviderScope`, `BlockInspector`, `PageInspector`) live in
  `@mosetta/react/editor`.
- **Rendering on the server**: pages are rendered on the server first. Do not touch `window`,
  `document` or `localStorage` while rendering or at the top of a module — only in effects and event
  handlers.
- **Preview mode contract**: every UI tile must render a clean, non-empty preview when
  `useIsPreviewMode()` is `true` (both in the palette picker and immediately after dropping onto a
  canvas with default settings and no children). Do not call `fetch()` or trigger backend mutations
  in preview mode; `useServerAction`, `useServerActionCall`, and `useServerActionStream` block
  execution by default in preview mode unless explicitly opted in with `allowInPreview: true` for
  a safe read-only query. Substitute realistic local sample data or a clean empty-slot placeholder
  when `useIsPreviewMode()` is `true`.

## The settings schema

```ts
// tiles/greeting/greeting.settings.ts
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { GREETING_PARTS } from './greetingCommon';
import type { IGreetingSettings } from './greetingCommon';

export const settings = settingsOf<IGreetingSettings>()(z.object({
  text: bindable(z.string().describe('the greeting, plain text')),
  tone: z.enum(['warm', 'cool']).describe('the colour behind it'),
  styles: styles(GREETING_PARTS).optional(),
}).describe('A greeting: a heading on a coloured band, with blocks under it'));
```

The build checks the schema against the settings type and puts it into the tile's descriptor: the
editor and assistants read what each setting does and which values it allows, and settings are
checked where they are written. Describe every field and the block itself in plain words — that text
is how others learn the block without reading its code.

## The editor side (optional)

Without one, a block's settings are edited by its schema. Write one when the form needs more than
fields:

```tsx
import { defineEditorSide, useSettingsDraft } from '@mosetta/react/editor';
import type { IGreetingSettings } from './greetingCommon';

export default defineEditorSide<IGreetingSettings>({
  Component() {
    const { draft, update } = useSettingsDraft<IGreetingSettings>();
    return <input value={draft.text} data-field="text" onChange={(e) => update({ text: e.target.value })} />;
  },
});
```

`data-field` marks a bindable field: the editor offers a translation reference beside it. An editor
side may also declare `preview` (a small tree that shows the block in the picker) and `variants`
(states worth seeing side by side on the block's page).

## Server actions

Code that must not run in the browser — reading a database, sending mail, using a secret — is a
server action. The token is shared by both sides; keep it in the common file:

```ts
// tiles/booking/bookingCommon.ts
import { ServerActionToken } from '@mosetta/server-action/core';

export interface IBookingInput { name: string; email: string; slot: string }
export const bookToken = new ServerActionToken<IBookingInput, { ok: boolean }>({ actionName: 'book' });
```

```ts
// tiles/booking/booking.server.ts
import { DiInject, DiServerAction, defineServerSide, SECRETS_TOKEN, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, ISecrets, IServerActionPayload } from '@mosetta/server-action/server';
import { bookToken } from './bookingCommon';
import type { IBookingInput } from './bookingCommon';

@DiServerAction(bookToken)
class BookAction extends ServerAction<IBookingInput, { ok: boolean }> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) {
    super();
  }

  authorize() {
    return true; // a visitor's form: anyone may send it
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ name: builder.string().min(1), email: builder.string().email(), slot: builder.string() });
  }

  async action({ input }: IServerActionPayload<IBookingInput>) {
    const token = await this.secrets.get('D1_TOKEN');
    // … write the booking with it
    return { ok: Boolean(token && input.slot) };
  }
}

export default defineServerSide({ services: [BookAction] });
```

```tsx
// in the component side
import { EServerActionStart } from '@mosetta/server-action/core';
import { useServerAction } from '@mosetta/react/server-action';

const booking = useServerAction({ token: bookToken, start: EServerActionStart.START_MANUAL });
// booking.start?.(input) sends it; booking.isLoading(), booking.isSuccess(), booking.serverData
```

- **`authorize` is required.** It says who may call: `true` for anyone, or a check of the `caller` it is
  given (what the host vouches for — on the platform, `may`: what the person may do on the site;
  ask it with `can` from `@mosetta/server-action/access`).
- **Input is validated** by `createSchema` before `authorize` and the action run.
- **Reading data** for a page: `useServerAction({ token, input })` starts as the block renders and
  caches by input; `start: EServerActionStart.START_FROM_SERVER` runs it during server rendering, so
  the page arrives with the data in it.
- **Secrets** are asked for by name (`UPPER_SNAKE_CASE`) and set in the site's settings; a value is
  never in the code or the environment. The server side of a tile is named like its component
  (`booking.server.ts` beside `booking.component.tsx`).

### The block a call comes from

The input is whatever the browser sent — anybody can send anything. What the site's author set on
the block (the hours a booking form offers, the address a contact form writes to) is given to the
action separately, read by the host from the page itself: `block` beside `input`, in `action` and in
`authorize`.

```ts
async action({ input, block }: IServerActionPayload<IBookingInput>) {
  const hours = (block?.settings.hours ?? []) as string[];
  if (!hours.includes(input.slot)) return { ok: false }; // not a time this form offers
  // … write the booking
  return { ok: true };
}
```

- `block` is `{ page, node, reference, settings, draft }`: the page's name, the block's id on it, the
  block's tile, its settings as stored, and whether it was read from a draft. A translated text in
  the settings stays a reference (`{ $ref: … }`), as the page stores it.
- Actions that read the calling block's settings declare `capabilities: ['block.settings']` (or
  `optionalCapabilities: ['block.settings']`) on `@DiServerAction` and `blockContext: true` on the
  shared `ServerActionToken` (`mosetta build` fails if they disagree). Actions without
  `'block.settings'` skip `BlockReader` on the server and automatically deduplicate queries
  page-wide on the client without sending `x-mosetta-block-origin`.
- When enabled, the host finds the calling block on the page as published; in a draft's preview, in
  the draft — for the site's editors only, everybody else gets the published page.
- `block` is `null` when the call comes from no page, when the block is not on the page as published
  (a stale tab, a new block not published yet), or when it is not a tile of this palette at the
  action's own version. An action that needs the block's settings refuses then: never fall back to
  something the input says.
- Inside a prefab, the block's id is `<prefab's id on the page>/<id in the prefab>` and its settings
  are as rendered, the instance's fields filled. A block inside a library's prefab is not read.

## Documenting a tile

A tile's documentation lives in its code, in `/** */` comments that open with a tag. Every other
comment is for whoever edits the code and is never published. The build renders the tagged
comments of all a tile's sides into one Markdown page shipped beside the tile; the editor and
assistants read it (`describe_block` gives it with the settings schema), and the palette's page
lists every block with a line from it.

```tsx
// tiles/greeting/greeting.component.tsx
/**
 * @doc Greeting
 *
 * A heading on a coloured band, with blocks under it. The words may be a translation reference,
 * so a site in several languages greets each reader in theirs.
 */

/**
 * @howto Put a call to action under it
 *
 * Place a {@link button} inside the greeting: its children render under the heading, as many as
 * you like. Give the button the same tone as the band.
 */

/**
 * @pitfall A band without words
 *
 * An empty `text` renders an empty band. Keep a default in `defaultSettings()` and show a hint in
 * the preview (`useIsPreviewMode()`) when the author cleared it.
 */
```

| tag | what it opens |
|---|---|
| `@doc Title` | the tile's page: what the block is and does — one per tile, usually in the component side |
| `@topic Title` | a titled section: how a part of it works |
| `@howto Title` | a recipe: the steps to get something done with it |
| `@example Title` | a worked example — code in a fence |
| `@pitfall Title` | what goes wrong, how to tell, what to do instead |

The body is Markdown. `{@link target|words}` links to another block's page or a section of it:
`{@link button}` (a block of the same palette), `{@link @mosetta/ui-kit-react/card#slots}` (a block by its
package name and a section's anchor — the section's title as a slug), `{@link #a-band-without-words}`
(a section of this page). A link to a framework module names the package and the file:
`{@link @mosetta/react/hooks/useStyler}`. Write for a reader who sees the page alone — an author
in the editor, an assistant choosing a block — and describe the settings in the schema, not here:
the page ends with a table made from the schema.

## Rules of a project's palette on the platform

- Its package name is the project's own; it holds the project's tiles (and the packages they import), every
  tile with its integrity — the build writes it. No prefabs: a project's prefabs are its content.
- It is built over the platform's tiles: the UI kit and the framework come from the platform, not
  from the palette. Name them in `package.json` at the versions the template gives.
- Types are checked before a release: a type error in the palette's own files stops it, and the
  error comes back as the checker's line.
- Every release is the next patch version. Pages keep the version they name; update a block on a
  page to take the new one.
- A **draft** is a build that is no release: no version spent, the site unchanged. It comes with a
  link to the site with its blocks: the tab shows the draft's blocks on every page, whatever version
  the page names — their server side included — for anybody who has the link, for a week, nobody
  signed in; the page's corner menu switches drafts, block by block. Release once it is right. The
  palette keeps its last 10 drafts.
