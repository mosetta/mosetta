// Layer 2 React blueprint renderer invariants:
// - Exactly 2 React contexts cross the tree (`DI` + immutable `NodeContext` pointer carrying only `id`):
//   mutable node data/children live in DI-keyed `nodeStatesOf(di)`, never in React context, so edits
//   never invalidate untouched sibling `memo` bailouts.
// - Child elements are keyed by `${child.id}@${child.reference}` so shared prefabs preserve DOM and
//   React state across page navigations while a changed tile reference remounts cleanly.
import { INodePointer, IProvidedChild, nodeStatesOf, ProvideNode } from '../hooks/NodeContext';
import { useHydrated } from '../hooks/clientState';
import { usePageOf } from '../hooks/usePage';
import { IComponentSide } from '../utils/definers';
import { tileScopeClass } from '../utils/tileReference';
import { ComponentErrorHandler } from './ComponentErrorHandler';
import { memo, Suspense, useEffect, useMemo, useState } from 'react';
import type { FC } from 'react';
import { IWithBlueprintNode } from '@mosetta/core/internal';
import { useTile } from '../hooks/useTile';
import { BlockScope, DI_CONTAINER_TOKEN, IWithDi } from '@mosetta/di';
import { ProvideDi, ProvideDiScope, useDi, useDiScope } from '../hooks/di';
import { isNodeServerRendered, PAGE_MANAGER_TOKEN } from '@mosetta/runtime/client';
import type { ISsrFlags } from '@mosetta/runtime/client';


/**
 * The tree node's identity in the DOM, carried by the scope host of every rendered node.
 * The editor's preview agent hit-tests and measures through it (`closest('[data-mosetta-node]')`);
 * integration tests address nodes by it too.
 *
 * Emitted ALWAYS, not only under preview: the preview flag is a browser-side realm mark, so a
 * conditional attribute would make the client's first render disagree with the server's HTML and
 * break hydration. The cost is one short attribute per node.
 *
 * The host is `display: contents`, so it generates no box of its own — a reader wanting geometry
 * measures the CONTENTS (a Range over the element), not the element.
 */
export const NODE_ID_ATTRIBUTE = 'data-mosetta-node';

/**
 * The tree node's tile reference in the DOM, carried beside `data-mosetta-node` so the editor's
 * preview agent identifies outlet and block references directly instead of parsing CSS classes.
 */
export const NODE_REF_ATTRIBUTE = 'data-mosetta-ref';

/** what a module shows where it has nothing to show (an editor side with no form for this placement) */
function Nothing(): null {
  return null;
}

// Inner body: resolving the module (useTile) and rendering it both happen HERE, INSIDE the error
// boundary — so a failed module load (useTile throws its ILoadedTile.error) is isolated to this subtree
// exactly like a render-time error, and falls back instead of crashing the app.
function ModuleTreeNodeBody({ moduleTreeNode, ssrRendered }: IWithBlueprintNode & { ssrRendered: boolean }) {
  const module = useTile<IComponentSide<unknown> & { readonly Endpoint?: FC }>(moduleTreeNode.reference);
  // an editor side mounted for an ADDRESS of the site (placement `endpoint`) shows its form of the
  // address's settings; anywhere else a module shows its Component
  const placement = (moduleTreeNode.settings as { placement?: unknown } | undefined)?.placement;
  const Component: FC = (placement === 'endpoint' ? module.Endpoint : module.Component) ?? Nothing;

  if (!Component.displayName) {
    Component.displayName = moduleTreeNode.reference;
  }

  // the branch's server-renderedness travels to children AS A PROP, not through the pointer: a
  // boolean prop stays identical across edits, so an untouched sibling's memo holds — reading it
  // from the PARENT's pointer would re-render every child whenever the parent's data changed
  const children = useMemo(() => (moduleTreeNode.children ?? []).map<IProvidedChild>(childComponent => {
    return {
      // keyed by id AND module: across a client-side move the same id may name another
      // block — a kept fiber would carry its error state and scope over
      // eslint-disable-next-line no-use-before-define -- recursive tree renderer
      child: <BlueprintNodeRenderer key={`${childComponent.id}@${childComponent.reference}`}
                                    moduleTreeNode={childComponent}
                                    inheritedSsr={ssrRendered}/>,
      slot: childComponent.slot ?? 'default',
    };
  }), [moduleTreeNode, ssrRendered]);

  // The node's DATA goes into the DI-keyed store, written as the renderer walks: children read
  // it during THEIR render, which react guarantees comes after this one. The write is idempotent
  // per pass, so StrictMode's double render and a discarded concurrent pass leave nothing torn.
  // The POINTER carries only the id — identity-stable, so the context never propagates and an
  // untouched sibling's memo bailout survives an ancestor's edit (react does not stop context
  // propagation at a nested provider — a data-carrying pointer would re-render every descendant).
  const di = useDi(DI_CONTAINER_TOKEN);
  nodeStatesOf(di).set(moduleTreeNode.id, { node: moduleTreeNode, ssrRendered, children });
  // a node that left the tree takes its state along (the id may return later — with fresh state)
  useEffect(() => () => {
    nodeStatesOf(di).delete(moduleTreeNode.id);
  }, [di, moduleTreeNode.id]);

  // every block owns a SCOPE, chained to the parent block's: what an ancestor registers for its
  // subtree (a dock panel's tab handle) is resolved by walking this chain — no wrapped containers.
  // Born DURING the render (like the node state above): the children resolve through it in their
  // own renders, which react guarantees come after this one.
  const parentScope = useDiScope();
  const [scope] = useState(() => {
    const blockScope = new BlockScope(parentScope);
    di.registerScope(blockScope);
    return blockScope;
  });
  useEffect(() => () => di.disposeScope(scope), [di, scope]);

  const pointer = useMemo<INodePointer>(() => ({ id: moduleTreeNode.id }), [moduleTreeNode.id]);

  return (
    <ProvideNode value={pointer}>
      <ProvideDiScope scope={scope}>
        {/* layout-neutral scope host: module CSS is prefixed with `.<tileScopeClass(reference)>` */}
        <div className={tileScopeClass(moduleTreeNode.reference)}
             {...{ [NODE_ID_ATTRIBUTE]: moduleTreeNode.id, [NODE_REF_ATTRIBUTE]: moduleTreeNode.reference }}
             style={{ display: 'contents' }}>
          <Component />
        </div>
      </ProvideDiScope>
    </ProvideNode>
  );
}

/**
 * MEMOIZED, and that is the whole reason a live tree update is affordable. A content edit builds
 * new objects only along the path to the node it touches (see the content model's tree ops) — every
 * other subtree keeps its identity, so an unchanged node here gets the very same prop and is
 * skipped entirely, together with everything under it. Without this, re-rendering the root would
 * walk the page: siblings of the edited node, and every top-level branch, would render again for
 * a keystroke that has nothing to do with them.
 *
 * The two things that must pierce the memo do: the node pointer is a context (an update reaches
 * consumers through skipped parents), and the hydration gate is a per-renderer store subscription
 * (react re-checks it after hydration on every subscriber, memo or not).
 */
export const BlueprintNodeRenderer = memo(function BlueprintNodeRenderer({ moduleTreeNode, inheritedSsr }: IWithBlueprintNode & { inheritedSsr: boolean }) {
  // effective-ssr gate (SSR epic stage 4): during the hydration MIRROR PASS a node the server
  // did not render is a HOLE (null) — the first client render reproduces the server's HTML, so
  // hydrateRoot is safe unconditionally; after mount holes fill in. The same gate prunes the
  // SERVER render to exactly the page's closure (useHydrated is never true there — effects
  // don't run). Branch state arrives as a prop (see the children construction in the body);
  // checked BEFORE useTile — a hole's module is not even in the server holder.
  const hydrated = useHydrated();
  const rendered = isNodeServerRendered(moduleTreeNode as ISsrFlags, inheritedSsr);
  if (!rendered && !hydrated) return null;
  // the boundary + Suspense are in place BEFORE the module resolves. Error boundary OUTSIDE
  // Suspense: a load/render *error* → fallback; a not-yet-loaded module *suspends* (useTile
  // throws the load promise) → Suspense.
  return (
    <ComponentErrorHandler moduleTreeNode={moduleTreeNode}
                           ssrRendered={rendered}>
      <Suspense fallback={<></>}>
        <ModuleTreeNodeBody moduleTreeNode={moduleTreeNode}
                            ssrRendered={rendered} />
      </Suspense>
    </ComponentErrorHandler>
  );
});

// memoized for the same reason as the node renderer: the root maps the page's children on every
// live update, and a branch whose node did not change must not be walked again.
export const BlueprintRoot = memo(function BlueprintRoot({ di, moduleTreeNode }: IWithDi & IWithBlueprintNode) {
  // What the first renderer inherits: the envelope's ssrRendered STAMP (NOT the raw ssr flag: a
  // preview or a degraded page carries ssr:true but arrives with an empty #root). Subscribed to
  // the live page, handed down as a boolean prop — the renderer's memo compares it for free.
  const manager = useMemo(() => di.getByToken(PAGE_MANAGER_TOKEN), [di]);
  const page = usePageOf(manager);
  const inheritedSsr = (page as { ssrRendered?: unknown } | null)?.ssrRendered === true;
  return (
    <ProvideDi di={di}>
      <BlueprintNodeRenderer moduleTreeNode={moduleTreeNode}
                             inheritedSsr={inheritedSsr} />
    </ProvideDi>
  );
});
