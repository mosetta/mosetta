// The palette's HOVER PREVIEW: a bubble that shows what a block looks like before it is placed.
//
// WHERE IT RENDERS. In the editor's own realm, not in an iframe — this is a thumbnail on hover,
// and a whole runtime boot per hover would cost more than it tells. The price is paid honestly:
// the previewed module renders inside its OWN app container (its own DI, its own server-action
// cache — nothing shared with the editor), its head writes are dropped (NullHeadWriter: a block
// that sets a title must not retitle the workbench), and the bubble resets the inherited styles
// the editor's panels would otherwise lend it. A preview is therefore APPROXIMATE — the page's
// own cascade is not here. When the storybook's preview isolates land, only the host changes:
// what to render is the module's business (IEditorModule.PreviewComponent), where — ours.
//
// WHAT IT RENDERS. The editor facet's `PreviewComponent` if the module ships one — the case where
// a bare block says nothing without children or services. Otherwise the component facet itself,
// seeded with its own `defaultSettings()`.
//
// THE BOX. Fixed, and the content is scaled into it: a block rendered at the bubble's own width
// would be a phone-sized rendering of something authored for a page, and a box that grew with its
// content would shudder as previews swap under the pointer.
import { createPortal } from 'react-dom';
import { Component, ErrorInfo, FC, ReactNode, useEffect, useState } from 'react';
import { createAppContainer, IModule, IModulesHolder, MODULES_HOLDER_TOKEN, NullHeadWriter } from '@distrojs/runtime/client';
import { useComponent } from '@distrojs/react/hooks';
import { useDi } from '@distrojs/react/di';
import { moduleScopeClass, ModuleTreeRoot } from '@distrojs/react/tree';
import { ProvideClient } from '@distrojs/react/context';
import { ProvideDi } from '@distrojs/react/di';
import type { IModuleTreeNode, IPage } from '@distrojs/core';
import type { DiContainer } from '@distrojs/di';

/** the bubble, in editor pixels */
const BOX_WIDTH = 320;
const BOX_HEIGHT = 220;
/** what the block is rendered AT before being scaled down — a page's width, not a bubble's */
const VIRTUAL_WIDTH = 1200;
const SCALE = BOX_WIDTH / VIRTUAL_WIDTH;
/** distance from the row, and how far the beak sits below the bubble's top edge */
const GAP = 12;
const EDGE = 8;

export interface IPreviewTarget {
  readonly reference: string;
  /** from the catalog: whether a paired editor facet exists at all — worth loading only then */
  readonly hasEditor: boolean;
  /** the hovered row, in window coordinates */
  readonly anchor: { readonly top: number; readonly left: number; readonly right: number };
}

const editorReferenceOf = (reference: string) => reference.replace('_t_component_', '_t_editor_');

/** the editor's own fallback facet — what a preview that threw shows instead of the exception */
const PREVIEW_FALLBACK = '_ns_distrojs-editor_t_component_n_previewFallback_v_0_0_1';

interface IComponentFacet {
  defaultSettings?: () => Record<string, unknown>;
}

interface IEditorFacet {
  PreviewComponent?: FC;
}

async function loadModule(holder: IModulesHolder, reference: string): Promise<IModule | undefined> {
  const loaded = holder.loadModule ? await holder.loadModule(reference) : holder.getModule(reference);
  return loaded?.error ? undefined : loaded;
}

/** the synthetic page a preview renders as: one block, and a fallback for when it throws */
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
 * own (which is why the synthetic page names a fallback facet), but a custom PreviewComponent
 * renders outside it — and a module that fails to LOAD never reaches a boundary at all.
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

interface IPreviewPlan {
  readonly Custom?: FC;
  readonly settings: Record<string, unknown>;
}

/**
 * Loads the facets and builds the container the specimen will render in. Kept OUT of the specimen
 * itself so the bubble knows whether there is anything to show before it opens the scaler: a
 * status message must never go through it — at a thumbnail's scale, readable text becomes
 * three pixels tall.
 */
function usePreviewPlan(reference: string, hasEditor: boolean) {
  const holder = useDi(MODULES_HOLDER_TOKEN);
  const [plan, setPlan] = useState<IPreviewPlan | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        // the fallback rides along: the tree renderer reads it from the holder WITHOUT loading
        // (it must not throw while handling an error), so it has to be there before anything fails
        const [component] = await Promise.all([loadModule(holder, reference), loadModule(holder, PREVIEW_FALLBACK)]);
        if (!component?.module) throw new Error(`preview: ${reference} did not load`);
        const editor = hasEditor ? await loadModule(holder, editorReferenceOf(reference)) : undefined;
        const Custom = (editor?.module as IEditorFacet | undefined)?.PreviewComponent;
        const settings = (component.module as IComponentFacet).defaultSettings?.() ?? {};
        if (alive) setPlan({ Custom, settings });
      } catch {
        if (alive) setFailed(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [holder, reference, hasEditor]);

  const [di] = useState(() => createAppContainer({
    // the synthetic page is what the tree renderer's error boundary reads its fallback from
    moduleTreeNode: previewPageOf(reference),
    // …and a previewed block writes into no head at all, least of all the workbench's
    headWriter: new NullHeadWriter(),
  }));

  return { plan, failed, di };
}

/** the specimen itself, and nothing else — this is what the scaler contains */
function PreviewSpecimen({ reference, plan, di }: { reference: string; plan: IPreviewPlan; di: DiContainer }) {
  if (plan.Custom) {
    const { Custom } = plan;
    return (
      <ProvideClient>
        <ProvideDi di={di}>
          <Custom />
        </ProvideDi>
      </ProvideClient>
    );
  }
  // the ordinary path: the block as the page would render it, seeded with its own defaults
  const node: IModuleTreeNode = { id: '__preview-node', reference, settings: plan.settings, children: [] };
  return <ModuleTreeRoot di={di}
                         moduleTreeNode={node} />;
}

/** where the bubble goes: beside the row, clamped into the window, beak left on the row's line */
function place(anchor: IPreviewTarget['anchor']): { top: number; left: number; beak: number; flipped: boolean } {
  const view = { width: window.innerWidth, height: window.innerHeight };
  const flipped = anchor.right + GAP + BOX_WIDTH > view.width - EDGE;
  const left = flipped
    ? Math.max(EDGE, anchor.left - GAP - BOX_WIDTH)
    : Math.min(anchor.right + GAP, view.width - EDGE - BOX_WIDTH);
  // grows DOWN from the row — until there is no down left, and then it slides up while the beak
  // stays on the row it belongs to
  const wanted = anchor.top - GAP;
  const top = Math.max(EDGE, Math.min(wanted, view.height - EDGE - BOX_HEIGHT));
  return { top, left, beak: Math.max(6, Math.min(anchor.top - top, BOX_HEIGHT - 16)), flipped };
}

/**
 * The bubble itself — in a PORTAL, because the panel it is anchored to scrolls and clips its own
 * content, and this has to leave the dock entirely. Pointer-transparent: it is something to look
 * at, never something to reach, so it can never steal the hover that opened it.
 */
export function ComponentPreview({ target }: { target: IPreviewTarget }) {
  const [box] = useState(() => place(target.anchor));
  const { plan, failed, di } = usePreviewPlan(target.reference, target.hasEditor);
  // A module's css is scoped to its own class, and this markup lands on the BODY — outside the
  // scope host the renderer put around the palette. Without a host of its own the bubble arrives
  // with no styles whatever: not fixed, not sized, no background, parked under a full-height dock.
  const scope = moduleScopeClass(useComponent().reference);
  return createPortal(
    <div className={scope}
         style={{ display: 'contents' }}>
      <div className={`palette-preview${box.flipped ? ' palette-preview--flipped' : ''}`}
           data-component-preview={target.reference}
           style={{ top: `${box.top}px`, left: `${box.left}px`, width: `${BOX_WIDTH}px`, height: `${BOX_HEIGHT}px` }}>
        <span className="palette-preview__beak"
              style={{ top: `${box.beak}px` }} />
        {/* the states are drawn in the BUBBLE's own pixels; only the specimen goes through the
          scaler, where a sentence would come out three pixels tall */}
        {failed && <PreviewFailed />}
        {!failed && !plan && <div className="palette-preview__loading">…</div>}
        {!failed && plan && (
        // the boundary is OUTSIDE the scaler for the same reason: what it renders is a message
          <PreviewBoundary>
            <div className="palette-preview__stage"
                 style={{ width: `${VIRTUAL_WIDTH}px`, height: `${BOX_HEIGHT / SCALE}px`, transform: `scale(${SCALE})` }}>
              <PreviewSpecimen key={target.reference}
                               reference={target.reference}
                               plan={plan}
                               di={di} />
            </div>
          </PreviewBoundary>
        )}
      </div>
    </div>,
    document.body,
  );
}
