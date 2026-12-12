/**
 * @ui-surface editor.embedded — Standalone in-browser embedded visual editor for sandboxes and landing
 * @ui-case editor.embedded.mount-and-controls — Embedded editor mounts tree and canvas panes, switches mobile pane tabs, applies theme, hides header when configured, and resets page
 */
// Embedded live Mosetta editor: mounts the real TreeView + Canvas (with real selection overlay,
// SettingsPopover, InsertPopover, Undo/Redo, and PublishModal) over a client-only
// InMemoryEditorBackend and ClientPreviewFrameHost. Zero network calls, instant edits, and
// optional live sync to the outer host page on Publish.
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { GlobalScope, type DiContainer } from '@mosetta/di';
import type { IBlueprintNode } from '@mosetta/core';
import type { IPageDoc } from '@mosetta/content';
import { useDiOptional } from '@mosetta/react';
import { BlueprintRoot, ProvideDiScope } from '@mosetta/react/internal';
import { TILES_HOLDER_TOKEN } from '@mosetta/runtime/client';
import { usePlatformTheme } from '@mosetta/ui';
// `@mosetta/editor/embedded` is a JS library entrypoint (built via buildDependency, not a tile),
// so it must never import `.css` files directly; its mounted `treeView` and `canvas` tiles load
// `@mosetta/ui/platform-theme.css` through the tile CSS pipeline.
import { TooltipHost } from '../../tiles/content/tooltips';
import {
  EmbeddedEditorRuntime,
  type IEmbeddedEditorModules,
  type IEmbeddedPaletteInfo,
  type IEmbeddedTileSpec,
} from './embeddedRuntime';

export { EmbeddedEditorRuntime } from './embeddedRuntime';
export type { IEmbeddedEditorModules, IEmbeddedPaletteInfo, IEmbeddedTileSpec } from './embeddedRuntime';

export interface IEmbeddedEditorProps {
  readonly palette: IEmbeddedPaletteInfo;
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

interface IEmbeddedEditorHeaderProps {
  readonly liveRev: number;
  readonly mobilePane: 'canvas' | 'tree';
  readonly onSelectPane: (pane: 'canvas' | 'tree') => void;
  readonly onReset: () => void;
}

interface IEmbeddedEditorBodyProps {
  readonly ready: boolean;
  readonly mobilePane: 'canvas' | 'tree';
  readonly di: DiContainer;
  readonly treeNode: IBlueprintNode;
  readonly canvasNode: IBlueprintNode;
}

function EmbeddedEditorHeader({
  liveRev,
  mobilePane,
  onSelectPane,
  onReset,
}: IEmbeddedEditorHeaderProps): ReactElement {
  return (
    <div className="mosetta-embedded-editor__chrome">
      <div className="mosetta-embedded-editor__title">
        <span className="mosetta-embedded-editor__pip" />
        <strong>mosetta workbench</strong>
        <span className="mosetta-embedded-editor__meta">home&nbsp;· live rev {liveRev}&nbsp;· live sandbox</span>
      </div>
      <div className="mosetta-embedded-editor__controls">
        <div className="mosetta-embedded-editor__mobile-tabs">
          <button type="button"
                  className={mobilePane === 'tree' ? 'is-on' : ''}
                  onClick={() => onSelectPane('tree')}>
            Tree
          </button>
          <button type="button"
                  className={mobilePane === 'canvas' ? 'is-on' : ''}
                  onClick={() => onSelectPane('canvas')}>
            Canvas
          </button>
        </div>
        <button type="button"
                className="mosetta-embedded-editor__reset"
                data-test-id="embedded-editor-reset"
                onClick={onReset}>
          Reset page
        </button>
      </div>
    </div>
  );
}

function EmbeddedEditorBody({
  ready,
  mobilePane,
  di,
  treeNode,
  canvasNode,
}: IEmbeddedEditorBodyProps): ReactElement {
  if (!ready) {
    return (
      <div className="mosetta-embedded-editor__body">
        <div className="mosetta-embedded-editor__tree" />
        <div className="mosetta-embedded-editor__canvas" />
      </div>
    );
  }
  return (
    <div className={`mosetta-embedded-editor__body mosetta-embedded-editor__body--${mobilePane}`}>
      <aside className="mosetta-embedded-editor__tree"
             data-test-id="embedded-editor-tree">
        <BlueprintRoot di={di}
                       moduleTreeNode={treeNode} />
      </aside>
      <div className="mosetta-embedded-editor__canvas"
           data-test-id="embedded-editor-canvas">
        <BlueprintRoot di={di}
                       moduleTreeNode={canvasNode} />
      </div>
    </div>
  );
}

function useEmbeddedThemeEffect(theme: 'dark' | 'light'): void {
  useEffect(() => {
    if (typeof document === 'undefined' || theme !== 'dark') return undefined;
    document.documentElement.dataset.mosettaEmbeddedTheme = 'dark';
    return () => {
      delete document.documentElement.dataset.mosettaEmbeddedTheme;
    };
  }, [theme]);
}

/** Mounts a self-contained Mosetta editor workbench over an in-memory backend and local preview iframe. */
export function EmbeddedEditor({
  palette,
  tiles,
  initialDoc,
  editorVersion,
  editorModules,
  onPublish,
  onReset,
  height = 760,
  theme,
  hideHeader = false,
}: IEmbeddedEditorProps): ReactElement {
  const { theme: platformTheme } = usePlatformTheme('dark');
  const resolvedTheme = theme ?? platformTheme;
  const outerHolder = useDiOptional(TILES_HOLDER_TOKEN);
  const [liveRev, setLiveRev] = useState(1);
  const [mobilePane, setMobilePane] = useState<'canvas' | 'tree'>('canvas');
  const [ready, setReady] = useState(Boolean(editorModules));

  const resolvedEditorVersion = useMemo(
    () => editorVersion ?? EmbeddedEditorRuntime.detectVersion(),
    [editorVersion],
  );
  const editorRefs = useMemo(
    () => EmbeddedEditorRuntime.editorRefsFor(resolvedEditorVersion),
    [resolvedEditorVersion],
  );
  const runtime = useMemo(() => new EmbeddedEditorRuntime({
    palette,
    tiles,
    initialDoc,
    editorRefs,
    editorModules,
    outerHolder,
    onPublish: (doc, rev) => {
      setLiveRev(rev);
      onPublish?.(doc, rev);
    },
  }), []);

  useEffect(() => {
    if (ready) return undefined;
    let cancelled = false;
    void runtime.loadEditorModules().then(() => {
      if (!cancelled) setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [ready, runtime]);

  useEffect(() => () => {
    runtime.dispose();
  }, [runtime]);

  useEmbeddedThemeEffect(resolvedTheme);

  const treeNode: IBlueprintNode = useMemo(() => ({ id: 'embedded-tree', reference: editorRefs.tree, children: [] }), [editorRefs.tree]);
  const canvasNode: IBlueprintNode = useMemo(() => ({ id: 'embedded-canvas', reference: editorRefs.canvas, children: [] }), [editorRefs.canvas]);

  function handleReset(): void {
    runtime.reset(initialDoc);
    setLiveRev(1);
    onReset?.();
  }

  return (
    <div className={`mosetta-embedded-editor mosetta-embedded-editor--${resolvedTheme}`}
         data-test-id="embedded-editor"
         data-theme={resolvedTheme}
         data-embedded-theme={resolvedTheme}
         style={{ height: typeof height === 'number' ? `${height}px` : height }}>
      {!hideHeader ? (
        <EmbeddedEditorHeader liveRev={liveRev}
                              mobilePane={mobilePane}
                              onSelectPane={setMobilePane}
                              onReset={handleReset} />
      ) : null}

      <ProvideDiScope scope={GlobalScope.singleton()}>
        <TooltipHost>
          <EmbeddedEditorBody ready={ready}
                              mobilePane={mobilePane}
                              di={runtime.di}
                              treeNode={treeNode}
                              canvasNode={canvasNode} />
        </TooltipHost>
      </ProvideDiScope>
    </div>
  );
}
