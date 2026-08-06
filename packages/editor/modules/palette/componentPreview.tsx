// The palette's HOVER PREVIEW: a bubble beside the row, showing what a block looks like.
//
// DECLARED AS DATA. A preview exists where the module's editor facet says so — `preview: 'self'`
// for a block that stands on its own, or a tree for anything richer. Nothing to declare, nothing
// shown: a block rendered alone out of any composition is a guess, and a guess presented as "this
// is what you are about to place" is worse than no answer.
//
// MOUNTED, NOT RENDERED (ADR-0034). The editor does not render the specimen with its own react —
// it hands an element and a tree to a ROOT module and asks it to mount them. That is what keeps
// the protocol from being react-only: a provider whose blocks are written in something else ships
// a root of its own, and the same call renders them. The root used here is, in order: the one the
// preview tree names, the one the block's own library ships, and failing both the editor's.
//
// ONE MOUNT, MANY PREVIEWS. The application lives as long as the panel; a new row hands it a new
// tree (IMountHandle.render → the page manager). No mounting on hover, no empty box while a
// module loads.
//
// SIZED BY WHAT IT SHOWS, up to a ceiling, never shrinking while one preview is open.
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { IModule, IModulesHolder, MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import { useComponent } from '@distrojs/react/hooks';
import { useDi } from '@distrojs/react/di';
import { moduleScopeClass } from '@distrojs/react/tree';
import type { IMountHandle, IPreviewTree, IRootComponentModule, TPreviewSpec } from '@distrojs/react';
import type { IModuleTreeNode } from '@distrojs/core';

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
  /** from the catalog: no editor facet, no declaration — nothing to load and nothing to ask */
  readonly hasEditor: boolean;
  /** a root module of the block's OWN library, when it ships one (catalog `isRoot`) */
  readonly libraryRoot?: string;
  /** the hovered row, in window coordinates */
  readonly anchor: { readonly top: number; readonly left: number; readonly right: number };
}

const editorReferenceOf = (reference: string) => reference.replace('_t_component_', '_t_editor_');

/** the editor's own root — the one that exists to be hosted (see previewRoot.component.tsx) */
const previewRootOf = ({ namespace, version }: { namespace: string; version: string }) => `_ns_${namespace}_t_component_n_previewRoot_v_${version}`;

/** what a preview that threw shows instead of the exception — the tree renderer reaches for it */
const PREVIEW_FALLBACK = '_ns_distrojs-editor_t_component_n_previewFallback_v_0_0_1';

interface IComponentFacet {
  defaultSettings?: () => Record<string, unknown>;
}

interface IEditorFacet {
  preview?: TPreviewSpec;
}

async function loadModule(holder: IModulesHolder, reference: string): Promise<IModule | undefined> {
  const loaded = holder.loadModule ? await holder.loadModule(reference) : holder.getModule(reference);
  return loaded?.error ? undefined : loaded;
}

/** the page a specimen is mounted as: its own root, its own fallback, and the specimen inside */
function previewPage(rootReference: string, children: readonly IModuleTreeNode[]): IModuleTreeNode {
  return {
    id: '__preview',
    reference: rootReference,
    children: children as IModuleTreeNode[],
    ...{ pattern: '/', fallback: PREVIEW_FALLBACK },
  };
}

type TPlan
  = | { readonly status: 'looking' }
  /** the module says nothing about how it looks alone — then the palette says nothing either */
  | { readonly status: 'none' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready'; readonly root: IRootComponentModule; readonly tree: IModuleTreeNode };

/**
 * Reads the declaration, turns it into a tree, and finds the root that can mount it. Everything
 * here is data and module loading — no rendering of anyone else's UI.
 */
function usePreviewPlan(target: IPreviewTarget | null, self: { namespace: string; version: string }): TPlan {
  const holder = useDi(MODULES_HOLDER_TOKEN);
  const [plan, setPlan] = useState<TPlan>({ status: 'looking' });

  useEffect(() => {
    let alive = true;
    if (!target) return undefined;
    if (!target.hasEditor) {
      setPlan({ status: 'none' });
      return undefined;
    }
    setPlan({ status: 'looking' });
    void (async () => {
      try {
        const [editor, component] = await Promise.all([
          loadModule(holder, editorReferenceOf(target.reference)),
          loadModule(holder, target.reference),
          // the tree renderer reads the fallback from the holder WITHOUT loading (it must not
          // throw while handling an error), so it has to be there before anything fails
          loadModule(holder, PREVIEW_FALLBACK),
        ]);
        const spec = (editor?.module as IEditorFacet | undefined)?.preview;
        if (!spec) {
          if (alive) setPlan({ status: 'none' });
          return;
        }
        const declared: IPreviewTree = spec === 'self'
          ? {
            children: [{
              id: '__preview-node',
              reference: target.reference,
              settings: (component?.module as IComponentFacet | undefined)?.defaultSettings?.() ?? {},
              children: [],
            }],
          }
          : spec;
        // whose root: the one the declaration names, the block's own library, or ours
        const rootReference = declared.reference ?? target.libraryRoot ?? previewRootOf(self);
        const rootModule = (await loadModule(holder, rootReference))?.module as IRootComponentModule | undefined;
        if (!rootModule?.mount) throw new Error(`preview: ${rootReference} cannot mount anything`);
        if (alive) setPlan({ status: 'ready', root: rootModule, tree: previewPage(rootReference, declared.children) });
      } catch {
        if (alive) setPlan({ status: 'failed' });
      }
    })();
    return () => {
      alive = false;
    };
  }, [holder, target, self.namespace, self.version]);

  return plan;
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
export function ComponentPreview({ target }: { target: IPreviewTarget | null }) {
  const self = useComponent().reference;
  const plan = usePreviewPlan(target, self);
  const stage = useRef<HTMLDivElement | null>(null);
  const mounted = useRef<{ handle: IMountHandle; root: IRootComponentModule } | null>(null);
  const [size, setSize] = useState({ width: MIN_WIDTH, height: MIN_HEIGHT });

  // THE application: mounted on first need, handed a new tree afterwards. A different root (a
  // provider with a binding of its own) means a different application — that one is remounted.
  useEffect(() => {
    if (plan.status !== 'ready' || !stage.current) return;
    if (mounted.current && mounted.current.root !== plan.root) {
      mounted.current.handle.unmount();
      mounted.current = null;
    }
    if (mounted.current) mounted.current.handle.render(plan.tree);
    else mounted.current = { root: plan.root, handle: plan.root.mount!(stage.current, { tree: plan.tree }) };
    setSize({ width: MIN_WIDTH, height: MIN_HEIGHT }); // measured again for the new specimen
  }, [plan]);

  useEffect(() => () => {
    mounted.current?.handle.unmount();
    mounted.current = null;
  }, []);

  // measured after the specimen renders, and never allowed to shrink while it is shown: a box
  // that followed its content downwards would twitch as data arrived
  useEffect(() => {
    const element = stage.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const grow = () => setSize((seen) => ({
      width: Math.min(MAX_WIDTH, Math.max(seen.width, element.scrollWidth)),
      height: Math.min(MAX_HEIGHT, Math.max(seen.height, element.scrollHeight)),
    }));
    const observer = new ResizeObserver(grow);
    observer.observe(element);
    grow();
    return () => observer.disconnect();
  }, [plan.status]);

  const shown = target !== null && (plan.status === 'ready' || plan.status === 'failed');
  const box = place(target?.anchor ?? { top: 0, left: 0, right: 0 }, size);
  return createPortal(
    <div className={moduleScopeClass(self)}
         style={{ display: 'contents' }}>
      {/* the application outlives the hover, so the bubble is always in the document and merely
          hidden — unmounting it on every pointer-out would defeat the point of mounting once */}
      <div className={`palette-preview${box.flipped ? ' palette-preview--flipped' : ''}`}
           data-component-preview={shown ? target.reference : undefined}
           hidden={!shown}
           style={{ top: `${box.top}px`, left: `${box.left}px`, width: `${size.width}px`, height: `${size.height}px` }}>
        <span className="palette-preview__beak"
              style={{ top: `${box.beak}px` }} />
        {plan.status === 'failed' && (
          <div className="palette-preview__failed"
               data-preview-failed>Could not render this preview</div>
        )}
        <div className="palette-preview__content"
             ref={stage} />
      </div>
    </div>,
    document.body,
  );
}
