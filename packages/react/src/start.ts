// @distrojs/runtime/react — the react-specific start surface. The default script
// facet of a root module is a one-liner over this entry; preact/custom mounting writes its own
// facet body against `start()` instead. React lives HERE so the `/bootstrap` core stays
// package-agnostic; as a script facet dependency these imports are externalized like any
// module's — the SHARED react instance, never a bundled second copy (the hooks dispatcher of a
// bundled react-dom would not be the one the tree's modules read).
import { createElement, type ComponentType } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { start, type IPageTree } from '@distrojs/runtime/bootstrap';

const MOUNTED = '__distrojsMounted__';

/**
 * `start()` + UNCONDITIONAL hydrate of the root module's `Component` (the first
 * render is the mirror pass — it reproduces the server HTML exactly, empty shell = all holes,
 * so hydration is always clean). Idempotent: two mounting script facets on one page is an
 * authoring error — the second call warns and skips.
 */
export async function startAndMount(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[MOUNTED]) {
    console.warn('[distrojs] startAndMount: page already mounted — skipped (one mounting script facet per page)');
    return;
  }
  g[MOUNTED] = true;

  const boot = await start();
  if (!boot) return; // start() already reported the fatal
  const root = boot.tree.reference ? boot.holder.getModule(boot.tree.reference) : undefined;
  const Component = root && root.module ? root.module.Component : undefined;
  if (Component == null) {
    console.error('[distrojs] startAndMount: root module has no Component export');
    boot.rootEl.textContent = '[distrojs] runtime failed: root module has no Component export';
    return;
  }
  hydrateRoot(
    boot.rootEl,
    createElement(Component as ComponentType<{ moduleTreeNode: IPageTree }>, { moduleTreeNode: boot.tree }),
  );
}
