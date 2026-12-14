# @mosetta/editor

## 0.0.139

- Load sidebar links and entity badges from enabled Workbench extensions.

## 0.0.129

- Read pinned external tile catalogs through the Workbench host connection.

## 0.0.128

- Carry the project’s permission to manage custom domains through Workbench requests.

## 0.0.127

- Review palette capabilities and manage palette-owned pages and prefabs in Workbench.

## 0.0.126

- Manage the project address and custom domains in Workbench.

## 0.0.125

- Let project owners grant program keys permission to manage project alerts and dashboards.

## 0.0.124

- Keep the Query Explorer Run button accessible while suggestions are open.

## 0.0.123

- Update the Workbench event client to 0.0.14.

## 0.0.122

- Keep Canvas and Workbench controls accessible at narrow widths, recover when another session publishes a draft, and refresh access revisions after invitations change.

## 0.0.121

- Add Health and Query Explorer with comparisons, funnels, and dataset export.
- Surface active alerts in Workbench and add saved dashboards with batched queries.

## 0.0.97

- Publish palette metadata in `package.json` and use canonical tile references in the workbench and preview.
- Read the three-tier code catalog and load component settings on demand.
- Package browser-built drafts with the catalog metadata required for publication.

## 0.0.95

- Harden `@mosetta/editor/embedded` dark studio theme selector specificity over dynamically loaded scoped tile stylesheets and remove the 24px bottom canvas strip (`--canvas-foot: 0px`).
- Render workbench shell children in preview mode and strip static workbench section segments in `basePathOf`.

## 0.0.94

- Add custom SVG chevron spacing to workbench `<select className="wb-input">` controls (scope selector, roles, people) so the dropdown arrow no longer sticks to the right border.

## 0.0.93

- Switch served-page loader detection from `system.js` to `loader.js` and rebuild against framework `0.0.39` and `@mosetta/browser-forge@0.0.5` (`esbuild` passive factory format).

## 0.0.92

- Display named draft channels, source badges (`PR`, `MR`, `Agent`, `Local`, `CI`), and external source links across distributions, drafts, canvas block version pickers, and browser forge uploads.

## 0.0.91

- Auto-detect the host page's installed `@mosetta/editor` version in `@mosetta/editor/embedded` so dynamically loaded editor tiles always share the host's React/DI context across releases.

## 0.0.90

- Add client-side embedded editor (`@mosetta/editor/embedded`), dark studio theme, rich JSON Schema settings form, and `+ New tile` modal in local dev workbench.
- Support `workbench.translate` service role badges in palette server views.

## 0.0.87

- Match the exact `pushBodyOf` tar layout (`public/` and `private/` paths with `{ catalogs, files, provenance }`) when uploading browser-built drafts to `/__mosetta__/forge/draft`.

## 0.0.86

- Run palette type-checking (`check_code`) and draft builds (`build_draft`) directly inside the browser via a Web Worker, Cache API package store, and null-origin sandbox, falling back to the server build container automatically when needed.

## 0.0.85

- Browse people, invitations, roles and scopes in responsive Workbench layouts.
- Open sessions and sign out from the account menu, including in the folded sidebar.

## 0.0.84

- Manage project scopes, scoped roles, people, invitations and sessions from the workbench.
- Edit, publish and preview saved resources through typed authority checks; preserve HTTP failures in tools.
- Use managed media and project memory while keeping each person’s conversations private.

## 0.0.83

- The parts a palette plays in the workbench — its assistant, dictation — belong to the palette, whichever way the site connects it: a palette that runs here as the site's own code can play them too, and its page names them.
- The Services addresses (`/workbench/services…`) are no addresses any more: palettes live at `/workbench/palettes`.

## 0.0.82

- Where a palette's server runs is shown with the palette: Tile palettes marks a palette whose server runs at the site that publishes it, and its page shows that server — what it may do on the site, how it stands, disconnecting — or, for a palette other sites add from this one, the sites using it.
- A palette from another site is added from Tile palettes ("Add from another site"), through its consent.
- The Services section is gone; its addresses lead to the palettes.

## 0.0.81

- The sites using a service show those using it now; the connections their sites ended are folded away.
- Connecting a service already connected at that version says so.

## 0.0.80

- Services in the workbench: the services the site takes and those it offers, as cards; a service's page says what it may do on the site in words and disconnects it; connecting one goes through a consent page.
- A site that offers a service sees the sites using it, and can stop serving one and serve it again.
- The API lists the site's addresses as cards; an address, and a new one, open on a page of their own.
- Tile palettes marks a palette the site takes as a service with its publisher.

## 0.0.79

- Dictation goes to a service the site takes where it writes dictation out — the assistant of its own site — before the host's.

## 0.0.78

- The workbench's assistant can be a service the site takes: where a service says it is the workbench's assistant, the panel asks its turn at the site's own address and the site sends it on to the service's publisher. A site that takes none keeps the host's assistant.
- The catalog's distributions say what they ask of a site as a service.

## 0.0.77

- Everything an assistant works on a site with is the site's own tools: replace a draft whole (`save_draft`), make a prefab (`create_prefab`), share a preview for up to a week (`share_preview`), put a picture in the media store (`media_upload_url`, `upload_media_from_url`), read and change the site's notes (`read_notes`, `edit_notes`), see what it links (`list_resources`) and what changed (`read_journal`).
- A tool that makes or publishes a page or a prefab writes it down in the site's journal.
- The connector for assistants works for a person signed in with a browser too: it calls the site with the person's own key, which the host gives.

## 0.0.76

- The site's memory is the editor's own code: a server module `memory` keeps the site's notes and each person's conversations with the assistant in the site's content, and what the site links from outside and its journal in the site's own database. The workbench's Home cards and the assistant's history ask it; the assistant and any program working on the site reach it as the person.

## 0.0.75

- A block's page — what it is for, its settings as a table, how to restyle it — ships beside it, and the catalog names it: the workbench and assistants open it from the block.
- The assistant's `edit_draft` names the `ssr` operation: whether a page, or one branch of it, renders on the server.

## 0.0.74

- The connector for assistants serves the host's own tools beside the palettes' — on mosetta's platform: a preview link to share, a picture of a page, media copied in, a web page read, the site's own code, its notes, resources, icon and journal. A tool a palette offers under the same name is the palette's; the form lists the host's tools apart.
- The connector tells the assistant how the content tools are worked with when the host does not.
- A draft can be thrown away by a tool (`discard_draft`); a draft a tool opens, changes or creates comes with a link that shows it for a day.

## 0.0.73

- An action at an address: the API tab offers the actions offering themselves beside the handlers, every other action on asking, and shows what an action takes.
- A palette's page lists its actions offering themselves at an address, with Install.

## 0.0.72

- The API tab shows every handler in its own words — its title, its description, where it comes from; nothing in it is particular to MCP.
- The connector for assistants says how to connect Claude in its own form.

## 0.0.71

- The API tab says a handler's form is loading while its code arrives.

## 0.0.70

- The connector for assistants is a handler of this palette (`mcp`): it serves every tool of the site's palettes, or only those an address picks, and calls each as the person who signed in.
- An address has settings like a block: the API tab shows the handler's own form (`Endpoint` of its tile's editor side) or one drawn from its settings.

## 0.0.69

- The workbench's API: addresses of the site that answer with its code — a connector for assistants (MCP) with the tools you pick, or a handler of a palette at a route of your choice. Claude connects by the address and signs in on the site itself.
- The editor's content tools come with it: an assistant lists and reads pages, opens a draft, changes it by small operations, creates a page and publishes — as the person who signed in.
- A palette's page shows its server code — handlers and tools — with Install.

## 0.0.68

- The assistant's field is the Composer of the framework 0.0.21 — the same element, and the same dictation, as everywhere a person puts words in.

## 0.0.67

- Home's way into the assistant's room sits in the second column, over the published pages and prefabs.

## 0.0.66

- An option's look in the assistant's room shows once its page has loaded (it stayed blank in 0.0.65).

## 0.0.65

- Options side by side in the assistant's room: a few drafts the assistant made, each shown as a desktop would, with a button to take it; a new site's onboarding starts with them. The room draws no sidebar — its way around sits over the conversation.

## 0.0.64

- The assistant's room (`/workbench/assistant`): the conversation beside a stage that shows its work as it goes — the page it changes, the code it writes and a page with the blocks it built, its screenshots, the pictures it copies in. Home and the island lead there; moving a site in opens there.

## 0.0.63

- The assistant's work shows while it goes: one live line says what it is busy with — thinking, writing a call (with how much is written), steps running at once counted; the steps between its words fold into one line counted by kind; the task written for moving a site in shows as a card.

## 0.0.62

- A page renders on the server whole when a block of a tile palette imports a package the site keeps with the platform (`@mosetta/ui`): such blocks used to arrive empty and be drawn by the browser.

## 0.0.61

- The editor offers what the host says it keeps — the assistant, the project's notes, resources, journal and icon, kept conversations, dictation, the palettes switch — at the paths the host gives, and guesses none; built over the framework 0.0.20.

## 0.0.60

- A tile palette is turned on and off by a toggle beside its name on its page; the palettes turned off stay in the list, dimmed.

## 0.0.59

- Tile palettes are turned off and on right in Tile palettes, by the project's owner; a block of a palette turned off points there.

## 0.0.58

- Tile palettes have an icon of their own in the sidebar, no longer the prefabs' cube.

## 0.0.57

- A block's preview shows the blocks of other kits it holds (the blog's slider holds the UI kit's images) at the versions the site serves, not the long-gone ones it was written with.

## 0.0.56

- A tile palette's block shows on its page in Tile palettes, and places on a draft, even when it was built over an older framework than the editor's: the packages it imports are read where they lie.

## 0.0.55

- The assistant's conversations outlive a closed tab: History in its panel lists your earlier ones on this site and reopens them.

## 0.0.54

- Home shows what changed on the site lately — pages published, blocks released, its icon — as the platform wrote it down.

## 0.0.53

- The project's icon shows in the sidebar and on Home, where it is drawn, uploaded or removed; a page's settings give it an icon of its own and make it every page's in one click.

## 0.0.52

- Home links a repository of yours or a site's address to the project at any time; connecting GitHub brings you back here.

## 0.0.51

- The notes on Home say when they were written in English, and Save looks off while nothing changed.

## 0.0.50

- Home keeps the project's notes — what the site is, for whom, what was decided — read and edited in place; every conversation with the assistant starts with them.

## 0.0.49

- Home shows what the project links from outside — the repository its site's code came from, the address of the site it moved away from — each leading there; whoever linked one may unlink it.

## 0.0.48

- The assistant has no model menu: the platform starts every message on a small model and hands a hard task to a stronger one, shown in the chat as "a stronger model takes it on".

## 0.0.47

- The assistant's model picker reads Anthropic's own model names (`claude-opus-5-5` → Claude Opus 5.5).

## 0.0.46

- Moving a site in: the steps line counts reading the code as reading, not as writing blocks.

## 0.0.45

- Moving a site in: a turn that stops on an error says so on the steps line, and the model the
  platform builds with is named in the assistant's head.

## 0.0.44

- A site being moved in: the assistant's turns count against what moving it may spend, on the
  platform's strongest model, and the line of steps follows its plan — reading the old site,
  writing its blocks, building the pages, comparing with the original.

## 0.0.43

- The assistant asked from Home now keeps the canvas it opens up to date: a draft it makes and then
  changes shows the change there, not the page as it was before.

## 0.0.42

- A page the assistant makes and changes at once shows the change in the canvas it opened for it
  (the canvas read the draft before the change, and stayed there).

## 0.0.41

- A site made to move another one in opens its workbench with the assistant already at work: it reads
  the old site and builds a first home page here, and a line of steps over the conversation shows
  where it is — reading, building, checking the look, then your turn.

## 0.0.40

- A block of a page draft taken from a draft stays on the draft while the page is edited (the page's
  rules no longer take the place of the preview's own leads).
- The block's version menu keeps a width it can be read at in a narrow settings card.

## 0.0.39

- A palette's drafts are versions of it: the palette's version menu lists them, with what each is
  for, above the released ones; a draft picked there shows its blocks and opens the site with them
  in a tab of its own. The tab's corner menu changes which drafts it shows; the Drafts section and
  the browser-wide look are gone.
- A page draft takes a block from a draft: the block's version menu in its settings lists the
  version the page names and the block's drafts. The page's previews show the draft's block, and
  the page is published once the block is released and taken back.

## 0.0.38

- The Distributions tab reads a palette's drafts on the platform too (the pool was asked for in a
  way the platform's isolates refuse, and no drafts were shown).

## 0.0.37

- The Distributions tab shows a palette's drafts: turn a block of one on (or the whole draft) and the
  site shows it from the draft — every page, the canvas included — in this browser; the look's panel
  takes a block off, copies a link to the look for anybody, or turns it off.
- Previews open by their key: the canvas and a version opened in a tab go through the site's host,
  and the copied preview link opens for anybody, for a week, without signing in.
- A live edit in the canvas keeps the draft blocks of a look.

## 0.0.36

- Built with the framework 0.0.14: a page looked at with draft blocks (`?previewOverride=…`) shows
  the blocks it overrides from their drafts, wherever the page names them.

## 0.0.35

- Built with the framework 0.0.13: a block's server action is told the block it is called from —
  its settings as the page stores them, read by the host — so a form's server side can trust what
  the site's author set on it (the hours a booking form offers).

## 0.0.34

- A new page starts from the site's page preset: the prefab `pagePreset` — the blocks every page of
  the site begins with, and an `outlet` block where the page's own go. The preset is copied into the
  page; a site without one starts its pages in the frame of its home page. "Create a page" and the
  content API's `createPage` (with `preset: true`) both do it. The page preset may hold prefabs.

## 0.0.33

- The assistant's chat lets the person choose the model it works with, among the ones the platform
  offers (a larger one writes blocks that look better, and costs more); the choice is kept in this
  browser.

## 0.0.32

- Built with the framework 0.0.12, whose `@mosetta/react` ships the guide to writing tiles — a new
  project's tile palette starts on it.

## 0.0.31

- Built with the framework 0.0.11: a block of a project's own tile palette, placed on a page, loads
  from its palette wherever the workbench asks for it — the picker, the settings, the tree.

## 0.0.30

- A block of a project's own tile palette is placed with its default settings, and its page and
  preview show it: its code is loaded from the palette it comes from.

## 0.0.29

- Built with the framework 0.0.10: the platform's pages run the framework a new project's tile
  palette starts on.

## 0.0.28

- Built with the framework 0.0.9: a block of a project's own tile palette loads the platform's
  packages from the platform, where they lie.

## 0.0.27

- The block picker offers the blocks of every tile palette the site takes tiles from — a project's
  own palette beside the platform's — by the factory's rule: a brand comes from one palette, a
  palette's tile only with its integrity.
- Words of the vocabulary: the **Tile palettes** tab (at `/workbench/palettes`), **Tiles of this
  page** on the canvas bar, "block" for a placed tile.

## 0.0.26

- Built with the framework 0.0.7 and its vocabulary (tiles, blueprints, the factory, mosaics): the
  editor's own tiles live under `tiles/` and are defined with `define<Side>Side`. Nothing the editor
  shows changed.

## 0.0.25

- Built with the framework 0.0.6: a page's code may come from several sources — the site's renderer
  links each block, package and stylesheet at the base of the source that holds it, and the page
  tells the browser where each source lies. Nothing the editor shows changed.

## 0.0.24

- Every content action says who may call it: the site's editors only, as the host vouches for them
  (`roles` holds `editor`). The platform's gate no longer guards the editor's actions for it; a
  call from anybody else is refused by the action itself.

## 0.0.23

- Built with the framework 0.0.4: its server module carries the framework's code inside it, and that
  code moved (an action may now ask for the project's secrets and read its request). Nothing the
  editor does changed.

## 0.0.22

- A block's settings are checked against what the block describes (its settings schema): the
  settings form shows what does not fit — a plaque above the form names each issue, a click puts
  the caret in its field, and the field wears a red border; a setting the block does not have can
  be removed from there. The draft keeps saving as before.
- Publishing refuses a page whose blocks hold settings that do not fit, and says which.

## 0.0.21

- Dictation is written out by the platform where it offers that: the microphone records until it
  is pressed again (a clock shows how long), and the words appear a moment later — in whatever
  language was spoken, a phrase in another one included, with no language to choose. Sending while
  dictating sends what was said. Where the platform does not, the browser's own recognition stays.
- The assistant's conversation shows what it looked at: the screenshots a tool took appear under
  it, small, each opening whole.

## 0.0.20

- Switching the dictation's language while dictating goes on in the new language at once — it
  used to keep the old one, and a start that went wrong left the microphone unable to start again
  until the page was reloaded.

## 0.0.19

- Dictation works where the browser has no on-device recognition for the language: it asks first
  and goes to the browser's own service at once (a language the device can fetch is fetched for
  next time), and an on-device try that fails is retried there by itself. The microphone shows
  "listening" only while the browser hears.

## 0.0.18

- In the editor the Assistant's island sits exactly where the tree is: the tree's column takes the
  island's width while it is open, so the canvas beside it stays whole.

## 0.0.17

- The Assistant is an island over the workbench instead of a column beside it: at the bottom over
  Home and the lists (it folds to its input when you want the page back), over the tree in the
  editor — the canvas stays free. ⌘J / Ctrl+J opens and closes it.
- Its input grows with what you write, and you can dictate: the microphone writes what you say into
  it (your browser's own speech recognition, on the device where it can); the language you dictate
  in sits beside it.
- It shows what it works on: the block it is about to change is selected in the canvas, a draft it
  changes is opened if it was not, and the block it touched stays selected. It knows what you look
  at — the page in front, its draft, the block selected — so "this block" means that one.

## 0.0.16

- The Assistant's answers show a link by its address cut short (a signed preview link is long),
  and understand the little markdown a model writes: `[words](link)`, **bold**, `code`.

## 0.0.15

- A page the Assistant makes opens from anywhere in the workbench — from Home and the lists too,
  where there were no tabs to open it in.
- The Assistant's column stays above the canvas's bar when a narrow window lets the bar spill.

## 0.0.14

- An Assistant in the workbench: a column on the right where you ask for what you want on the
  site — it reads the pages, opens a draft, changes it and shows it to you; it publishes only when
  you say so. A draft it changes is read again into the canvas that holds it, a draft it makes is
  opened; the workbench is frozen while it works. Offered where the platform runs one.

## 0.0.13

- Built with the framework 0.0.3. Nothing of the editor itself changed: its server modules carry
  the framework's code inside them, and that code moved (a store write may now name a condition).

## 0.0.12

- Modules of this page waits up to half a minute for the preview's fonts — on a cold workbench the
  preview comes in later than the five seconds 0.0.11 gave it.

## 0.0.11

- Modules of this page opened from the address waits for the preview's document and its fonts
  before telling the fonts the text uses — it came before them and counted every face.

## 0.0.10

- Modules of this page folds the packages under one Packages row that still says what all of them
  weigh, and ends the list with a Total — the page's files, the HTML aside.
- What is open of it — the tool itself, the rows, the order — rides the address of the document
  in front (`?tool=…&tool-state=…`): a reload or a shared link opens the same, a tab coming to
  the front brings its own.

## 0.0.9

- The page root's server render writes the loader's script with CORS (`crossorigin`), like the
  stylesheets: the last file a page fetched without it.

## 0.0.8

- Modules of this page measures a file once per window — an address names one content for good —
  so opening it again asks for the page alone; a font the text does not use is no longer fetched
  to be weighed, only listed. The refresh button reads the catalog anew.
- The page root's server render declares every stylesheet with CORS (`crossorigin`), so the copy
  a browser keeps can be read by the tool.

## 0.0.7

- Modules of this page orders every level of its tree by the column clicked — name, size or gzip,
  a second click the other way — and draws behind each row the share of the first visit it weighs:
  green for a crumb, through yellow, red for a third of the page.

## 0.0.6

- Modules of this page reads as a tree by package: a distribution or a package with what it weighs
  on the page, opening on its blocks or entries, each opening on its dependencies — and a
  dependency on its own. The rules fold behind a row; the first visit and the repeat one open
  into their kinds; sizes stand in aligned columns.

## 0.0.5

- Modules of this page: a file the page loaded without CORS (a stylesheet's link, a script) is
  measured past the browser's cache, where its copy lacks the CDN's CORS headers; the fonts are
  counted by the faces the preview loaded — the ones its text uses — and a file that could not be
  read is said in the head.

## 0.0.4

- Editor tools: a block in the workbench shell's `tools` slot gets a button on the canvas bar and
  opens over the canvas, the tree still in sight; it loads when first opened.
- Modules of this page, the first tool: what the page makes a reader's browser fetch — its blocks
  and packages with their versions and sizes, the versions a rule took over crossed out, images and
  the fonts the text uses; the weight by kind, gzipped, for a first visit and a repeat one; the
  page's version rules, the built-in one and its own, added and removed as steps of the draft.
- The preview gets the editor's own blocks (the page root) at their latest, the way the server
  renders them, instead of the version the page was made with.

## 0.0.3

- A block's settings name where it comes from in their head — its distribution and the version the
  page uses (`mosetta-ui@0.0.1`), with a mark when a newer version is out.

## 0.0.2

- Versions: the picker offers each distribution at its latest version, with a choice of the others;
  outdated blocks are marked in the tree and above their settings; the toolbar's Updates window
  updates a page's blocks in one step, their settings moved through the block's own `upgrade`.
- The Distributions tab: a card per distribution, a version choice, what a version changed.
- A block's page: its playground, its variants, Copy block and Copy as JSON.
- A disconnected distribution's blocks stand as placeholders in the editor's preview.
- Library prefabs are offered live in their distribution's branch.
