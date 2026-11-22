# @mosetta/ui-kit-react

## 0.0.8

- Guard image and video editor facets against undefined draft fields during post-publish transitions.

## 0.0.7

- Load image and video previews through the scoped media contract and explicitly publish their managed assets.

## 0.0.6

- Every block has its page: what it is for, its settings, how to restyle it, the pitfalls — shipped beside the block and named in the catalog, so the workbench and assistants read it. Nothing a page shows changed; a page on 0.0.5 keeps it until its author updates it.

## 0.0.5

- A new block, Planned: a part of the site still to be built (a cart, a checkout). The editor and previews show construction tape with what will be here and what it waits for; visitors see a quiet "Coming soon" with its title. The other blocks did not change.

## 0.0.4

- Built with the framework 0.0.7 and its vocabulary: the blocks are tiles under `tiles/`, their sides
  defined with `defineComponentSide` and `defineEditorSide`. Nothing a page shows changed; a page on
  0.0.3 keeps it until its author updates it.

## 0.0.3

- Every block describes its settings (`<name>.settings.ts`): what each setting does and which values
  it takes, carried as JSON Schema in the block's catalog entry. An assistant reads it before it
  writes a block, and what it writes is checked against it. The blocks themselves are unchanged.

## 0.0.2

The first version of the UI kit released as a version of its own; 0.0.1 was deployed under one
version while it changed.

- Built with the framework 0.0.2.
- Variants: each block's editor facet names the shapes it is worth seeing in — a block's page in the
  editor shows them beside the live block; columns and section preview with content in them.
- The dock's preview names its panels the way the dock reads them.
- Each block wears an icon, and the distribution names itself (title, description, cover).
- The theme's settings laid out for a narrow card; typed bindings for the fields a provider fills.
