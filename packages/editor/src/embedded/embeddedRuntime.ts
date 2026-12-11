// Non-React runtime assembly and version/catalog helpers for @mosetta/editor/embedded.
import { DiContainer } from '@mosetta/di';
import type { IBlueprint } from '@mosetta/core';
import { formatBlueprintRef, formatDistributionId } from '@mosetta/runtime/naming';
import {
  ensureEditingSession,
  type EditingSession,
  type ICatalogEntry,
  type IContentMutationTarget,
  type IDistributionEntry,
  type IPageDoc,
} from '@mosetta/content';
import {
  DefaultPageManager,
  HEAD_WRITER_TOKEN,
  InertRouter,
  MemoryRefViews,
  NullHeadWriter,
  PAGE_MANAGER_TOKEN,
  PARENT_DI_TOKEN,
  PREVIEW_TYPE_TOKEN,
  REF_VIEWS_TOKEN,
  ROUTER_TOKEN,
  SSR_RENDER_CHANNEL_TOKEN,
  TILES_HOLDER_TOKEN,
  type ITilesHolder,
} from '@mosetta/runtime/client';
import {
  CLIENT_SERIALIZER_TOKEN,
  JsonClientSerializer,
  SERVER_ACTION_EXECUTOR_TOKEN,
} from '@mosetta/server-action/core';
import { ServerDataManager } from '@mosetta/server-action/client';
import { EXECUTION_ENV_TOKEN, SSR_ACTION_RECORDER_TOKEN } from '@mosetta/server-action/internal';
import { settingsJsonSchema, type z } from '@mosetta/settings';
import { PREVIEW_FRAME_HOST_TOKEN } from '../../tiles/canvas/previewFrameHost';
import { ProjectInfoStore } from '../../tiles/workbench/projectInfo';
import { ClientPreviewFrameHost } from './clientPreviewHost';
import { EmbeddedDocuments, InMemoryEditorBackend } from './inMemoryBackend';
import { LocalTilesHolder } from './localTilesHolder';

const DEFAULT_EDITOR_VERSION = '0.0.119';
const EDITOR_VERSION_RE = /@mosetta\/editor@([0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?)(?:\/([A-Za-z0-9_.-]+))?/g;

export interface IEmbeddedPaletteInfo {
  readonly brand: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
}

export interface IEmbeddedTileSpec {
  readonly name: string;
  readonly component: unknown;
  readonly schema?: z.ZodType;
  readonly description?: string;
}

export interface IEmbeddedEditorModules {
  readonly canvas: unknown;
  readonly treeView: unknown;
  readonly previewBridge: unknown;
}

export interface IEmbeddedEditorRefs {
  readonly canvas: string;
  readonly tree: string;
  readonly bridge: string;
}

export interface IBuildEmbeddedCatalogOptions {
  readonly palette: IEmbeddedPaletteInfo;
  readonly tiles: readonly IEmbeddedTileSpec[];
  readonly editorRefs: IEmbeddedEditorRefs;
  readonly editorModules?: IEmbeddedEditorModules;
}

export interface IEmbeddedCatalogBundle {
  readonly catalog: ICatalogEntry[];
  readonly distributions: IDistributionEntry[];
  readonly modules: Record<string, unknown>;
}

export interface IEmbeddedEditorRuntimeOptions {
  readonly palette: IEmbeddedPaletteInfo;
  readonly tiles: readonly IEmbeddedTileSpec[];
  readonly initialDoc: IPageDoc;
  readonly editorRefs: IEmbeddedEditorRefs;
  readonly editorModules?: IEmbeddedEditorModules;
  readonly outerHolder: ITilesHolder | null;
  readonly onPublish?: (doc: IPageDoc, rev: number) => void;
}

function findEditorVersion(text: string): { readonly tile: string | null; readonly dep: string | null } {
  let tile: string | null = null;
  let dep: string | null = null;
  for (const match of text.matchAll(EDITOR_VERSION_RE)) {
    const idx = match.index ?? 0;
    const isDep = text.slice(0, idx).endsWith('deps/') && (idx === 5 || !/[A-Za-z0-9_.-]/.test(text[idx - 6]));
    if (isDep) dep ??= match[1];
    else if (match[2]) tile ??= match[1];
    if (tile) break;
  }
  return { tile, dep };
}

/**
 * Owns the isolated DI container, in-memory backend, tile holder, preview host, and editing
 * session for an embedded Mosetta editor instance.
 */
export class EmbeddedEditorRuntime {
  readonly di: DiContainer;

  readonly holder: LocalTilesHolder;

  readonly backend: InMemoryEditorBackend;

  readonly session: EditingSession;

  readonly target: IContentMutationTarget;

  readonly editorRefs: IEmbeddedEditorRefs;

  constructor(options: IEmbeddedEditorRuntimeOptions) {
    this.editorRefs = options.editorRefs;
    const { catalog, distributions, modules } = EmbeddedEditorRuntime.buildCatalog({
      palette: options.palette,
      tiles: options.tiles,
      editorRefs: options.editorRefs,
      editorModules: options.editorModules,
    });
    this.holder = new LocalTilesHolder(modules, options.outerHolder);
    this.backend = new InMemoryEditorBackend({
      pageName: 'home',
      initialDoc: options.initialDoc,
      catalog,
      distributions,
      onPublish: options.onPublish,
    });
    const previewHost = new ClientPreviewFrameHost(this.holder, options.editorRefs.bridge);
    this.di = EmbeddedEditorRuntime.createContainer({
      holder: this.holder,
      backend: this.backend,
      previewHost,
      canvasRef: options.editorRefs.canvas,
    });
    this.target = EmbeddedDocuments.targetFor('home');
    this.session = ensureEditingSession(this.di);
    this.openDocument(options.initialDoc);
  }

  /** Detect the exact `@mosetta/editor` version served by the host document. */
  static detectVersion(doc?: Document | null): string {
    const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null);
    if (!targetDoc) return DEFAULT_EDITOR_VERSION;

    const envelopeText = targetDoc.getElementById('pageContent')?.textContent;
    if (envelopeText) {
      const { tile } = findEditorVersion(envelopeText);
      if (tile) return tile;
    }

    let depFallback: string | null = null;
    for (const el of targetDoc.querySelectorAll('link[href], script[src]')) {
      const href = el.getAttribute('href');
      const url = href ?? el.getAttribute('src');
      if (!url) continue;
      const { tile, dep } = findEditorVersion(url);
      if (tile) return tile;
      if (href && dep && !depFallback) depFallback = dep;
    }

    return depFallback ?? DEFAULT_EDITOR_VERSION;
  }

  /** Build a canonical component reference string for an embedded tile. */
  static tileRef(brand: string, name: string, version: string): string {
    return formatBlueprintRef({ pkg: brand, version, tile: name });
  }

  /** Resolve the three internal editor tile references for a given editor version. */
  static editorRefsFor(version: string): IEmbeddedEditorRefs {
    return {
      canvas: EmbeddedEditorRuntime.tileRef('@mosetta/editor', 'canvas', version),
      tree: EmbeddedEditorRuntime.tileRef('@mosetta/editor', 'treeView', version),
      bridge: EmbeddedEditorRuntime.tileRef('@mosetta/editor', 'previewBridge', version),
    };
  }

  /** Build the local catalog, distribution metadata, and module map for the embedded sandbox. */
  static buildCatalog(options: IBuildEmbeddedCatalogOptions): IEmbeddedCatalogBundle {
    const { palette, tiles, editorRefs, editorModules } = options;
    const modules: Record<string, unknown> = {};
    if (editorModules) {
      modules[editorRefs.canvas] = editorModules.canvas;
      modules[editorRefs.tree] = editorModules.treeView;
      modules[editorRefs.bridge] = editorModules.previewBridge;
    }
    const catalog: ICatalogEntry[] = [];
    for (const tile of tiles) {
      const id = EmbeddedEditorRuntime.tileRef(palette.brand, tile.name, palette.version);
      modules[id] = tile.component;
      const settingsSchema = tile.schema ? settingsJsonSchema(tile.schema) : undefined;
      catalog.push({
        id,
        reference: { namespace: palette.brand, type: 'component', name: tile.name, version: palette.version },
        assets: [],
        dependencies: [],
        hasEditor: false,
        ...(settingsSchema ? { settings: settingsSchema } : {}),
      });
    }
    const distributions: IDistributionEntry[] = [
      {
        id: formatDistributionId(palette.brand, palette.version),
        namespace: palette.brand,
        version: palette.version,
        title: palette.title,
        ...(palette.description ? { description: palette.description } : {}),
        base: true,
      },
    ];
    return { catalog, distributions, modules };
  }

  private static createContainer(options: {
    readonly holder: LocalTilesHolder;
    readonly backend: InMemoryEditorBackend;
    readonly previewHost: ClientPreviewFrameHost;
    readonly canvasRef: string;
  }): DiContainer {
    ProjectInfoStore.setOffline();
    const di = new DiContainer();
    const editorRootDoc: IBlueprint = {
      id: 'embedded-editor-root',
      reference: options.canvasRef,
      pattern: '/',
      children: [],
    };
    di.registerValueOfToken(TILES_HOLDER_TOKEN, options.holder);
    di.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager(editorRootDoc));
    di.registerValueOfToken(HEAD_WRITER_TOKEN, new NullHeadWriter());
    di.registerValueOfToken(SSR_RENDER_CHANNEL_TOKEN, null);
    di.registerValueOfToken(PARENT_DI_TOKEN, null);
    di.registerValueOfToken(REF_VIEWS_TOKEN, new MemoryRefViews());
    di.registerValueOfToken(PREVIEW_TYPE_TOKEN, null);
    di.registerValueOfToken(ROUTER_TOKEN, new InertRouter());
    di.registerValueOfToken(CLIENT_SERIALIZER_TOKEN, new JsonClientSerializer());
    di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
    di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null);
    di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, options.backend);
    di.registerServices(ServerDataManager);
    di.registerValueOfToken(PREVIEW_FRAME_HOST_TOKEN, options.previewHost);
    return di;
  }

  /** Preload the three editor tile modules through the local/outer tiles holder. */
  loadEditorModules(): Promise<void> {
    return Promise.all([
      this.holder.loadModule(this.editorRefs.tree),
      this.holder.loadModule(this.editorRefs.canvas),
      this.holder.loadModule(this.editorRefs.bridge),
    ]).then(() => undefined);
  }

  /** Reset backend state and re-open the initial document in the editing session. */
  reset(doc: IPageDoc): void {
    this.backend.reset(doc);
    this.openDocument(doc);
  }

  /** Dispose the isolated DI container on unmount. */
  dispose(): void {
    this.di.dispose();
  }

  private openDocument(doc: IPageDoc): void {
    this.session.openPage(
      'home',
      this.backend.initialDraftId,
      EmbeddedDocuments.clone(doc),
      'pages',
      this.target,
    );
  }
}
