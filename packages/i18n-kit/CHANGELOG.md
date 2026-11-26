# @mosetta/i18n-kit

## 0.0.7

- Resolve `workbench.translate` service routes from `/__mosetta__/services` with a local dev fallback instead of relying on provider-specific AI bindings.

## 0.0.5

- Ship the existing blocks with the identity and scoped content framework under a new immutable release.

## 0.0.4

- Every block has its page — what it is for, its settings, how to use it — shipped beside the block and named in the catalog. Nothing a page shows changed.

## 0.0.3

- Built with the framework 0.0.7 and its vocabulary: the blocks are tiles under `tiles/`, their sides
  defined with `defineComponentSide` and `defineEditorSide`. Nothing a page shows changed.

## 0.0.2

- Every block describes its settings (`<name>.settings.ts`): what each setting does and which values
  it takes, carried as JSON Schema in the block's catalog entry. An assistant reads it before it
  writes a block, and what it writes is checked against it. The blocks themselves are unchanged.
