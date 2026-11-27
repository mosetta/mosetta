/**
 * @doc Starting a page in the browser
 *
 * How a tree gets put somewhere (`@mosetta/react/start`). A page boots through its script side,
 * a one-liner over `startAndMount()`: it reads the page's envelope, installs the module resolver
 * and hydrates the page's root into the document. A host that is not the page — the editor
 * showing a block, a panel showing a form — has an element and a tree and asks the root to
 * `mount` it there. `reactRoot(Component)` makes a page root out of a chrome component;
 * `defaultReactRoot` is the one with the framework's default chrome. Hydration is used even into
 * an empty element: a node the server did not render is a hole that fills in after mount, so one
 * code path serves a page that arrived with HTML and a panel that arrived empty.
 */

// @mosetta/runtime/react — the react-specific start surface: how a tree gets PUT somewhere.
//
// Two callers, one implementation. A page boots through its script facet, which is a one-liner
// over `startAndMount()`; a HOST (the editor showing a block, a panel showing a form) has an
// element and a tree and asks the root module to mount it there. Rendering a distribution must
// not require being the page — see ADR-0034.
//
// react lives HERE so the `/bootstrap` core stays package-agnostic; as a script facet dependency
// these imports are externalized like any module's — the SHARED react instance, never a bundled
// second copy (the hooks dispatcher of a bundled react-dom would not be the one the tree's
// modules read).
import { createElement, type FC } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { start } from '@mosetta/runtime/bootstrap';
import type { IBlueprintNode } from '@mosetta/core';
import type { IMountHandle, IMountOptions, IRootComponentSide, IRootComponentProps } from '@mosetta/react';
import { DefaultRootComponent } from '@mosetta/react';

const MOUNTED = '__mosettaMounted__';

/**
 * HYDRATION, always — including into an element with nothing in it.
 *
 * An empty container is not a special case: the first client render is the MIRROR PASS, where a
 * node the server did not render returns a hole. A tree handed over by a host carries no
 * server-render stamp at all, so every node is a hole, so the first pass produces exactly the
 * nothing that is already there — and the holes fill in after mount. One code path for a page
 * that arrived with server HTML and for a panel that arrived empty.
 */
export function reactRoot(Component: FC<IRootComponentProps>): IRootComponentSide {
  return {
    Component,
    mount(element: HTMLElement, options: IMountOptions): IMountHandle {
      const app = (tree: IBlueprintNode) => createElement(Component, { moduleTreeNode: tree, parentDi: options.parentDi, preview: options.preview });
      const report = (err: unknown, kind: string): void => {
        const tel = (globalThis as { __mosettaTelemetry__?: { handle?: { error(e: unknown, a?: Record<string, unknown>, n?: string): void } } }).__mosettaTelemetry__?.handle;
        tel?.error(err, { reactHook: kind }, 'client.error');
      };
      const root = hydrateRoot(element, app(options.tree), {
        onUncaughtError: (err) => report(err, 'uncaught'),
        onRecoverableError: (err) => report(err, 'recoverable'),
      });
      if (!options.parentDi && !options.preview) {
        const tel = (globalThis as { __mosettaTelemetry__?: { handle?: { event(n: string, a?: Record<string, unknown>): void } } }).__mosettaTelemetry__?.handle;
        tel?.event('client.hydrated');
      }
      return {
        // the new tree travels as a prop; the root passes it to its page manager, which is what
        // everything under it actually reads (ADR-0033 §7)
        render: (tree) => root.render(app(tree)),
        unmount: () => root.unmount(),
      };
    },
  };
}

/** the root a page gets without writing one: DI birth + children, and the mounting to match */
export const defaultReactRoot = reactRoot(DefaultRootComponent);

/**
 * `start()` + mount of the page's own root module. Idempotent: two mounting script facets on one
 * page is an authoring error — the second call warns and skips.
 *
 * The root mounts ITSELF: `defineRootComponentSide(defaultReactRoot)` is what an app's root
 * module says, and the same member serves a host that wants this tree somewhere else. react-dom
 * riding into the root's closure costs the server nothing — the isolate substitutes the react
 * family at link time and no longer composes its artifacts (server closure.ts).
 */
export async function startAndMount(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[MOUNTED]) {
    console.warn('[mosetta] startAndMount: page already mounted — skipped (one mounting script facet per page)');
    return;
  }
  g[MOUNTED] = true;

  const boot = await start();
  if (!boot) return; // start() already reported the fatal
  const root = boot.tree.reference ? boot.holder.getModule(boot.tree.reference) : undefined;
  const module = root?.module as IRootComponentSide | undefined;
  if (module?.Component == null) {
    console.error('[mosetta] startAndMount: root module has no Component export');
    boot.rootEl.textContent = '[mosetta] runtime failed: root module has no Component export';
    return;
  }
  const mount = module.mount ?? reactRoot(module.Component).mount;
  // the boot envelope is a page tree with extras (catalog, host base, ssr stamp) — a superset of
  // what a mount needs
  mount(boot.rootEl, { tree: boot.tree as unknown as IBlueprintNode });
}
