# @mosetta/i18n-kit

## 0.0.3

- Built with the framework 0.0.7 and its vocabulary: the blocks are tiles under `tiles/`, their sides
  defined with `defineComponentSide` and `defineEditorSide`. Nothing a page shows changed.

## 0.0.2

- Every block describes its settings (`<name>.settings.ts`): what each setting does and which values
  it takes, carried as JSON Schema in the block's catalog entry. An assistant reads it before it
  writes a block, and what it writes is checked against it. The blocks themselves are unchanged.
