// Non-React runtime assembly and version/catalog helpers for @mosetta/editor/embedded.
import { DiContainer } from '@mosetta/di';
import type { IBlueprint } from '@mosetta/core';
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
  EXECUTION_ENV_TOKEN,
  JsonClientSerializer,
  SERVER_ACTION_EXECUTOR_TOKEN,
} from '@mosetta/server-action/core';
import { ServerDataManager, SSR_ACTION_RECORDER_TOKEN } from '@mosetta/server-action/client';
import { settingsJsonSchema, type z } from '@mosetta/settings';
import { PREVIEW_FRAME_HOST_TOKEN } from '../../tiles/canvas/previewFrameHost';
import { ClientPreviewFrameHost } from './clientPreviewHost';
import { EmbeddedDocuments, InMemoryEditorBackend } from './inMemoryBackend';
import { LocalTilesHolder } from './localTilesHolder';

const DEFAULT_EDITOR_VERSION = '0.0.96';
const EDITOR_VERSION_PATTERNS = [
  /_ns_mosetta-editor_t_[a-zA-Z]+_n_[a-zA-Z0-9_-]+_v_(\d+_\d+_\d+)/,
  /_ns_package_t_package_n_a_mosetta_editor_[^"'\s/]*_v_(\d+_\d+_\d+)/,
];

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

function versionSlug(version: string): string {
  return version.replace(/\./g, '_');
}

function parseEditorVersionFromText(text: string): string | null {
  for (const pattern of EDITOR_VERSION_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1].replace(/_/g, '.');
  }
  return null;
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
      const found = parseEditorVersionFromText(envelopeText);
      if (found) return found;
    }

    for (const link of targetDoc.querySelectorAll('link[href]')) {
      const href = link.getAttribute('href');
      if (!href) continue;
      const found = parseEditorVersionFromText(href);
      if (found) return found;
    }

    return DEFAULT_EDITOR_VERSION;
  }

  /** Build a canonical component reference string for an embedded tile. */
  static tileRef(brand: string, name: string, version: string): string {
    return `_ns_${brand}_t_component_n_${name}_v_${versionSlug(version)}`;
  }

  /** Resolve the three internal editor tile references for a given editor version. */
  static editorRefsFor(version: string): IEmbeddedEditorRefs {
    return {
      canvas: EmbeddedEditorRuntime.tileRef('mosetta-editor', 'canvas', version),
      tree: EmbeddedEditorRuntime.tileRef('mosetta-editor', 'treeView', version),
      bridge: EmbeddedEditorRuntime.tileRef('mosetta-editor', 'previewBridge', version),
    };
  }

  /** Build the local catalog, distribution metadata, and module map for the embedded sandbox. */
  static buildCatalog(options: IBuildEmbeddedCatalogOptions): IEmbeddedCatalogBundle {
    const { palette, tiles, editorRefs, editorModules } = options;
    const vSlug = versionSlug(palette.version);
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
        id: `_ns_${palette.brand}_t_distribution_n_${palette.brand}_v_${vSlug}`,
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
