// Embedded live Mosetta editor: mounts the real TreeView + Canvas (with real selection overlay,
// SettingsPopover, InsertPopover, Undo/Redo, and PublishModal) over a client-only
// InMemoryEditorBackend and ClientPreviewFrameHost. Zero network calls, instant edits, and
// optional live sync to the outer host page on Publish.
//
// Editor tile modules (`canvas`, `treeView`, `previewBridge`) are resolved through the host's
// TILES_HOLDER_TOKEN (already served by the primary tile host on any Mosetta site) or supplied
// explicitly via `editorModules` in standalone previews/tests — so consumers never duplicate the
// editor's CSS/JS bundle.
import { useEffect, useMemo, useState } from 'react';
import { DiContainer, GlobalScope } from '@mosetta/di';
import type { IBlueprint, IBlueprintNode } from '@mosetta/core';
import {
  ensureEditingSession,
  type ICatalogEntry,
  type IDistributionEntry,
  type IPageDoc,
} from '@mosetta/content';
import { BlueprintRoot, ProvideDiScope, useDiOptional } from '@mosetta/react';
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
} from '@mosetta/runtime/client';
import {
  CLIENT_SERIALIZER_TOKEN,
  EXECUTION_ENV_TOKEN,
  JsonClientSerializer,
  SERVER_ACTION_EXECUTOR_TOKEN,
} from '@mosetta/server-action/core';
import {
  ServerDataManager,
  SSR_ACTION_RECORDER_TOKEN,
} from '@mosetta/server-action/client';
import type { z } from '@mosetta/settings';
import { settingsJsonSchema } from '@mosetta/settings';
import { PREVIEW_FRAME_HOST_TOKEN } from '../../tiles/canvas/previewFrameHost';
import { TooltipHost } from '../../tiles/content/tooltips';
import { InMemoryEditorBackend } from './inMemoryBackend';
import { LocalTilesHolder } from './localTilesHolder';
import { ClientPreviewFrameHost } from './clientPreviewHost';

const DEFAULT_EDITOR_VERSION = '0.0.93';
const EDITOR_VERSION_PATTERNS = [
  /_ns_mosetta-editor_t_[a-zA-Z]+_n_[a-zA-Z0-9_-]+_v_(\d+_\d+_\d+)/,
  /_ns_package_t_package_n_a_mosetta_editor_[^"'\s/]*_v_(\d+_\d+_\d+)/,
];

function parseEditorVersionFromText(text: string): string | null {
  for (const pattern of EDITOR_VERSION_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1].replace(/_/g, '.');
  }
  return null;
}

/**
 * Detects the exact `@mosetta/editor` version served by the current host page so dynamically
 * loaded editor tiles (`treeView`, `canvas`, `previewBridge`) always share the same `@mosetta/react`
 * and `@mosetta/di` instances as the host page.
 */
export function detectEmbeddedEditorVersion(doc?: Document | null): string {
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

export interface IEmbeddedEditorProps {
  readonly palette: {
    readonly brand: string;
    readonly version: string;
    readonly title: string;
    readonly description?: string;
  };
  readonly tiles: readonly IEmbeddedTileSpec[];
  readonly initialDoc: IPageDoc;
  readonly editorVersion?: string;
  readonly editorModules?: IEmbeddedEditorModules;
  readonly onPublish?: (doc: IPageDoc, rev: number) => void;
  readonly onReset?: () => void;
  readonly height?: number | string;
  readonly theme?: 'dark' | 'light';
  readonly hideHeader?: boolean;
}

function versionSlug(version: string): string {
  return version.replace(/\./g, '_');
}

export function embeddedTileRef(brand: string, name: string, version: string): string {
  return `_ns_${brand}_t_component_n_${name}_v_${versionSlug(version)}`;
}

function buildCatalog(
  palette: IEmbeddedEditorProps['palette'],
  tiles: readonly IEmbeddedTileSpec[],
  editorRefs: { readonly canvas: string; readonly tree: string; readonly bridge: string },
  editorModules?: IEmbeddedEditorModules,
): {
  readonly catalog: ICatalogEntry[];
  readonly distributions: IDistributionEntry[];
  readonly modules: Record<string, unknown>;
} {
  const vSlug = versionSlug(palette.version);
  const modules: Record<string, unknown> = {};
  if (editorModules) {
    modules[editorRefs.canvas] = editorModules.canvas;
    modules[editorRefs.tree] = editorModules.treeView;
    modules[editorRefs.bridge] = editorModules.previewBridge;
  }
  const catalog: ICatalogEntry[] = [];
  for (const tile of tiles) {
    const id = embeddedTileRef(palette.brand, tile.name, palette.version);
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

export function EmbeddedEditor({
  palette,
  tiles,
  initialDoc,
  editorVersion,
  editorModules,
  onPublish,
  onReset,
  height = 760,
  theme = 'dark',
  hideHeader = false,
}: IEmbeddedEditorProps) {
  const outerHolder = useDiOptional(TILES_HOLDER_TOKEN);
  const [liveRev, setLiveRev] = useState(1);
  const [mobilePane, setMobilePane] = useState<'canvas' | 'tree'>('canvas');
  const [ready, setReady] = useState(Boolean(editorModules));

  const resolvedEditorVersion = useMemo(
    () => editorVersion ?? detectEmbeddedEditorVersion(),
    [editorVersion],
  );

  const editorRefs = useMemo(() => ({
    canvas: embeddedTileRef('mosetta-editor', 'canvas', resolvedEditorVersion),
    tree: embeddedTileRef('mosetta-editor', 'treeView', resolvedEditorVersion),
    bridge: embeddedTileRef('mosetta-editor', 'previewBridge', resolvedEditorVersion),
  }), [resolvedEditorVersion]);

  const runtime = useMemo(() => {
    const { catalog, distributions, modules } = buildCatalog(palette, tiles, editorRefs, editorModules);
    const holder = new LocalTilesHolder(modules, outerHolder);
    const backend = new InMemoryEditorBackend({
      pageName: 'home',
      initialDoc,
      catalog,
      distributions,
      onPublish: (doc, rev) => {
        setLiveRev(rev);
        onPublish?.(doc, rev);
      },
    });
    const previewHost = new ClientPreviewFrameHost(holder, editorRefs.bridge);

    const di = new DiContainer();
    const editorRootDoc: IBlueprint = {
      id: 'embedded-editor-root',
      reference: editorRefs.canvas,
      pattern: '/',
      children: [],
    };
    di.registerValueOfToken(TILES_HOLDER_TOKEN, holder);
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
    di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, backend);
    di.registerServices(ServerDataManager);
    di.registerValueOfToken(PREVIEW_FRAME_HOST_TOKEN, previewHost);

    const target = { resourceId: 'demo:home', incarnation: 'demo-incarnation-1', accessVersion: 1 };
    const session = ensureEditingSession(di);
    session.openPage(
      'home',
      backend.initialDraftId,
      JSON.parse(JSON.stringify(initialDoc)) as IPageDoc,
      'pages',
      target,
    );
    return { di, holder, backend, session, target };
  }, []);

  useEffect(() => {
    if (ready) return undefined;
    let cancelled = false;
    void Promise.all([
      runtime.holder.loadModule(editorRefs.tree),
      runtime.holder.loadModule(editorRefs.canvas),
      runtime.holder.loadModule(editorRefs.bridge),
    ]).then(() => {
      if (!cancelled) setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [ready, runtime, editorRefs]);

  useEffect(() => () => {
    runtime.di.dispose();
  }, [runtime]);

  useEffect(() => {
    if (typeof document === 'undefined' || theme !== 'dark') return undefined;
    document.documentElement.dataset.mosettaEmbeddedTheme = 'dark';
    return () => {
      delete document.documentElement.dataset.mosettaEmbeddedTheme;
    };
  }, [theme]);

  function handleReset(): void {
    runtime.backend.reset(initialDoc);
    runtime.session.openPage(
      'home',
      runtime.backend.initialDraftId,
      JSON.parse(JSON.stringify(initialDoc)) as IPageDoc,
      'pages',
      runtime.target,
    );
    setLiveRev(1);
    onReset?.();
  }

  const treeNode: IBlueprintNode = useMemo(() => ({
    id: 'embedded-tree',
    reference: editorRefs.tree,
    children: [],
  }), [editorRefs.tree]);

  const canvasNode: IBlueprintNode = useMemo(() => ({
    id: 'embedded-canvas',
    reference: editorRefs.canvas,
    children: [],
  }), [editorRefs.canvas]);

  return (
    <div className={`mosetta-embedded-editor mosetta-embedded-editor--${theme}`}
         data-test-id="embedded-editor"
         data-embedded-theme={theme}
         style={{ height: typeof height === 'number' ? `${height}px` : height }}>
      {!hideHeader ? (
        <div className="mosetta-embedded-editor__chrome">
          <div className="mosetta-embedded-editor__title">
            <span className="mosetta-embedded-editor__pip" />
            <strong>mosetta workbench</strong>
            <span className="mosetta-embedded-editor__meta">home · live rev {liveRev} · client-side sandbox (0 ms)</span>
          </div>
          <div className="mosetta-embedded-editor__controls">
            <div className="mosetta-embedded-editor__mobile-tabs">
              <button type="button"
                      className={mobilePane === 'tree' ? 'is-on' : ''}
                      onClick={() => setMobilePane('tree')}>Tree</button>
              <button type="button"
                      className={mobilePane === 'canvas' ? 'is-on' : ''}
                      onClick={() => setMobilePane('canvas')}>Canvas</button>
            </div>
            <button type="button"
                    className="mosetta-embedded-editor__reset"
                    data-test-id="embedded-editor-reset"
                    onClick={handleReset}>
              Reset page
            </button>
          </div>
        </div>
      ) : null}

      <ProvideDiScope scope={GlobalScope.singleton()}>
        <TooltipHost>
          {ready ? (
            <div className={`mosetta-embedded-editor__body mosetta-embedded-editor__body--${mobilePane}`}>
              <aside className="mosetta-embedded-editor__tree"
                     data-test-id="embedded-editor-tree">
                <BlueprintRoot di={runtime.di}
                               moduleTreeNode={treeNode} />
              </aside>
              <div className="mosetta-embedded-editor__canvas"
                   data-test-id="embedded-editor-canvas">
                <BlueprintRoot di={runtime.di}
                               moduleTreeNode={canvasNode} />
              </div>
            </div>
          ) : (
            <div className="mosetta-embedded-editor__body">
              <div className="mosetta-embedded-editor__tree" />
              <div className="mosetta-embedded-editor__canvas" />
            </div>
          )}
        </TooltipHost>
      </ProvideDiScope>
    </div>
  );
}
