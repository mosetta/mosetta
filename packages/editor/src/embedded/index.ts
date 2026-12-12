// Architectural invariants for @mosetta/editor (embedded & workbench surfaces):
// - Selection model: `EditingSessionHub` separates `active` vs `selection` anchor and maintains a
//   single blue selection across the entire workspace.
// - Async mutation UX: freeze the edited area (`data-frozen` / `aria-busy`) until fresh authoritative
//   data arrives so users cannot queue stale edits against outdated state.
// - Tooltips: NEVER use native HTML `title` attributes — use `data-tooltip` rendered by `TooltipHost`.
// - Portal scoping: every React portal MUST wrap its content in `moduleScopeClass(useComponent().reference)`
//   so module-scoped CSS continues to match outside the tile's DOM subtree.
export { EmbeddedEditor } from './embeddedEditor';
export type { IEmbeddedEditorModules, IEmbeddedEditorProps, IEmbeddedPaletteInfo, IEmbeddedTileSpec } from './embeddedEditor';
export { EmbeddedEditorRuntime } from './embeddedRuntime';
export type {
  IBuildEmbeddedCatalogOptions,
  IEmbeddedCatalogBundle,
  IEmbeddedEditorRefs,
  IEmbeddedEditorRuntimeOptions,
} from './embeddedRuntime';
export { EmbeddedDocuments, InMemoryEditorBackend } from './inMemoryBackend';
export type { IInMemoryBackendOptions } from './inMemoryBackend';
export { ClientPreviewFrameHost } from './clientPreviewHost';
export { EmbeddedTileNotFoundError, LocalTilesHolder } from './localTilesHolder';
export { PREVIEW_FRAME_HOST_TOKEN } from '../../tiles/canvas/previewFrameHost';
export type { IPreviewFrameHost } from '../../tiles/canvas/previewFrameHost';
export { PAGE_MANAGER_TOKEN, TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
export type { ITilesHolder, PageManager } from '@mosetta/runtime/client';
export type { IBlueprintNodeDoc, IPageDoc } from '@mosetta/content';
