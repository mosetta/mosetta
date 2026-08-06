// The palette's HOVER PREVIEW: a bubble beside the row, showing what a block looks like.
//
// DECLARED, never guessed. A preview exists only where the module's editor facet names a
// `PreviewComponent` — most say `DefaultPreviewComponent` and are done; whoever needs children or
// services of their own writes a specimen instead. A block rendered alone, out of any composition,
// is a guess, and a guess shown as "this is what you are about to place" is worse than no answer.
//
// SIZED BY WHAT IT SHOWS. The box follows its content up to a ceiling and never shrinks while one
// preview is open. The version before this laid the block out at a page's width and scaled the
// result into a fixed box: every preview came out an unreadable postage stamp — "guess the width
// the author meant" does not survive contact with real blocks.
//
// WHERE IT RENDERS. In the editor's realm, in an app container of its own (own DI, own cache,
// nothing shared) with a head writer that drops everything — a block that sets a page title must
// not retitle the workbench. The editor's cascade is still around it, which no container fixes;
// only an isolate would, and that is the storybook's job. Hosting the specimen through the
// runtime's own mount contract — so the editor need not know react at all — is the step after this.
import { createPortal } from 'react-dom';
import { Component, ErrorInfo, FC, ReactNode, Suspense, useEffect, useRef, useState } from 'react';
import { createAppContainer, IModule, IModulesHolder, MODULES_HOLDER_TOKEN, NullHeadWriter } from '@distrojs/runtime/client';
import { useComponent } from '@distrojs/react/hooks';
import { useDi } from '@distrojs/react/di';
import { moduleScopeClass } from '@distrojs/react/tree';
import { ProvideClient, ProvideComponent } from '@distrojs/react/context';
import { ProvideDi } from '@distrojs/react/di';
import type { IModuleReference, IPage } from '@distrojs/core';

/** the bubble grows with its content, between these */
const MIN_WIDTH = 160;
const MIN_HEIGHT = 80;
const MAX_WIDTH = 420;
const MAX_HEIGHT = 320;
/** distance from the row, and the margin the bubble keeps from the window's edges */
const GAP = 12;
const EDGE = 8;

export interface IPreviewTarget {
  readonly reference: string;
  /** from the catalog: no editor facet, no preview — nothing to load and nothing to ask */
  readonly hasEditor: boolean;
  /** the hovered row, in window coordinates */
  readonly anchor: { readonly top: number; readonly left: number; readonly right: number };
}

const editorReferenceOf = (reference: string) => reference.replace('_t_component_', '_t_editor_');

/** the editor's own fallback facet — what a preview that threw shows instead of the exception */
const PREVIEW_FALLBACK = '_ns_distrojs-editor_t_component_n_previewFallback_v_0_0_1';

const MODULE_NAME_RE = /^_ns_(?<namespace>.+)_t_(?<type>.+)_n_(?<name>.+)_v_(?<version>.+)$/;

function referenceOf(full: string): IModuleReference | null {
  const parts = MODULE_NAME_RE.exec(full)?.groups;
  return parts
    ? { namespace: parts.namespace, name: parts.name, type: parts.type, version: parts.version }
    : null;
}

interface IEditorFacet {
  PreviewComponent?: FC;
}

async function loadModule(holder: IModulesHolder, reference: string): Promise<IModule | undefined> {
  const loaded = holder.loadModule ? await holder.loadModule(reference) : holder.getModule(reference);
  return loaded?.error ? undefined : loaded;
}

/** the synthetic page a preview renders as: nothing of its own, and a fallback for when it throws */
const previewPageOf = (reference: string): IPage => ({
  id: '__preview',
  reference,
  pattern: '/',
  fallback: PREVIEW_FALLBACK,
  children: [],
});

function PreviewFailed() {
  return (
    <div className="palette-preview__failed"
         data-preview-failed>Could not render this preview</div>
  );
}

/**
 * A preview that throws must not take the palette with it. The tree renderer has a boundary of its
 * own (which is why the synthetic page names a fallback facet), but a specimen renders outside it —
 * and a module that fails to LOAD never reaches a boundary at all.
 */
class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // the message belongs in the console the developer already has open, not in the bubble
  }

  render() {
    if (this.state.failed) return <PreviewFailed />;
    return this.props.children;
  }
}

type TPreviewState
  = | { readonly status: 'looking' }
  /** the module says nothing about how it looks alone — then the palette says nothing either */
  | { readonly status: 'none' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly Specimen: FC };

/** loads the editor facet, and with it the answer to "is there a preview at all" */
function usePreviewState(reference: string, hasEditor: boolean): TPreviewState {
  const holder = useDi(MODULES_HOLDER_TOKEN);
  const [state, setState] = useState<TPreviewState>({ status: 'looking' });

  useEffect(() => {
    let alive = true;
    if (!hasEditor) {
      setState({ status: 'none' });
      return undefined;
    }
    void (async () => {
      try {
        // the fallback rides along: the tree renderer reads it from the holder WITHOUT loading
        // (it must not throw while handling an error), so it has to be there before anything fails
        const [editor] = await Promise.all([
          loadModule(holder, editorReferenceOf(reference)),
          loadModule(holder, reference),
          loadModule(holder, PREVIEW_FALLBACK),
        ]);
        if (!editor?.module) throw new Error(`preview: the editor facet of ${reference} did not load`);
        const Specimen = (editor.module as IEditorFacet).PreviewComponent;
        if (alive) setState(Specimen ? { status: 'ready', Specimen } : { status: 'none' });
      } catch {
        if (alive) setState({ status: 'failed' });
      }
    })();
    return () => {
      alive = false;
    };
  }, [holder, reference, hasEditor]);

  return state;
}

/**
 * The specimen, in a realm of its own: its own container, its own page (whose fallback catches a
 * module that throws), and the component context that tells DefaultPreviewComponent what it is
 * previewing — so a specimen never has to name itself.
 */
function PreviewStage({ reference, Specimen }: { reference: string; Specimen: FC }) {
  const [di] = useState(() => createAppContainer({
    moduleTreeNode: previewPageOf(reference),
    // a previewed block writes into no head at all, least of all the workbench's
    headWriter: new NullHeadWriter(),
  }));
  const parsed = referenceOf(reference);
  if (!parsed) return <PreviewFailed />;
  return (
    <ProvideClient>
      <ProvideDi di={di}>
        <ProvideComponent reference={parsed}>
          {/* the module is loaded before the specimen is mounted, but a specimen may reach for
              another one — and a suspension that escaped here would suspend the palette itself */}
          <Suspense fallback={null}>
            <Specimen />
          </Suspense>
        </ProvideComponent>
      </ProvideDi>
    </ProvideClient>
  );
}

/** where the bubble goes: beside the row, clamped into the window, beak on the row's own line */
function place(anchor: IPreviewTarget['anchor'], size: { width: number; height: number }) {
  const view = { width: window.innerWidth, height: window.innerHeight };
  const flipped = anchor.right + GAP + size.width > view.width - EDGE;
  const left = flipped
    ? Math.max(EDGE, anchor.left - GAP - size.width)
    : Math.min(anchor.right + GAP, view.width - EDGE - size.width);
  // grows DOWN from the row — until there is no down left, and then it slides up while the beak
  // stays on the row it belongs to
  const top = Math.max(EDGE, Math.min(anchor.top - GAP, view.height - EDGE - size.height));
  return { top, left, beak: Math.max(6, Math.min(anchor.top - top, size.height - 16)), flipped };
}

/**
 * The bubble — in a PORTAL, because the panel it is anchored to scrolls and clips its own content.
 * Wrapped in a scope host of the palette's module: css is built with that class as a prefix, and
 * markup portalled onto the body would otherwise arrive with no styles at all. Pointer-transparent:
 * something to look at, never to reach, so it can never steal the hover that opened it.
 */
export function ComponentPreview({ target }: { target: IPreviewTarget }) {
  const state = usePreviewState(target.reference, target.hasEditor);
  const scope = moduleScopeClass(useComponent().reference);
  const content = useRef<HTMLDivElement | null>(null);
  // measured after the specimen renders, and never allowed to shrink while this preview is open:
  // a box that followed its content downwards would twitch as data arrived
  const [size, setSize] = useState({ width: MIN_WIDTH, height: MIN_HEIGHT });
  useEffect(() => {
    const element = content.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const grow = () => setSize((seen) => ({
      width: Math.min(MAX_WIDTH, Math.max(seen.width, element.scrollWidth)),
      height: Math.min(MAX_HEIGHT, Math.max(seen.height, element.scrollHeight)),
    }));
    const observer = new ResizeObserver(grow);
    observer.observe(element);
    grow();
    return () => observer.disconnect();
  }, [state.status]);

  // nothing to show yet, or nothing to show at all: no box, not even an empty one
  if (state.status === 'looking' || state.status === 'none') return null;
  const box = place(target.anchor, size);
  return createPortal(
    <div className={scope}
         style={{ display: 'contents' }}>
      <div className={`palette-preview${box.flipped ? ' palette-preview--flipped' : ''}`}
           data-component-preview={target.reference}
           style={{ top: `${box.top}px`, left: `${box.left}px`, width: `${size.width}px`, height: `${size.height}px` }}>
        <span className="palette-preview__beak"
              style={{ top: `${box.beak}px` }} />
        <div className="palette-preview__content"
             ref={content}>
          {state.status === 'failed'
            ? <PreviewFailed />
            : (
              <PreviewBoundary>
                <PreviewStage key={target.reference}
                              reference={target.reference}
                              Specimen={state.Specimen} />
              </PreviewBoundary>
            )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
