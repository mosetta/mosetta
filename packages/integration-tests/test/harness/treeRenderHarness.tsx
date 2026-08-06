// What a LIVE TREE UPDATE costs, counted through the real renderer.
//
// The editor's preview no longer reloads: a new tree goes into the page manager and the
// application re-renders around it. That makes one question worth an actual measurement rather
// than an argument — WHO re-renders when one node's settings change. Content edits preserve the
// identity of every untouched subtree (see insertChildInDoc/updateNodeSettingsInDoc), so the
// answer should be "the path down to that node, and nobody else".
//
// Runs in jsdom, bundled with one pinned react copy (see the test that imports this).
import { createRoot } from 'react-dom/client';
import { DefaultRootComponent } from '@distrojs/react/tree';
import { useChildren } from '@distrojs/react/context';
import { useSettings } from '@distrojs/react/hooks';
import { useDi } from '@distrojs/react/di';
import { MODULES_HOLDER_GLOBAL, PAGE_MANAGER_TOKEN, PageManager } from '@distrojs/runtime/client';
import type { IModuleTreeNode, IPage } from '@distrojs/core';

const ref = (name: string) => `_ns_probe_t_component_n_${name}_v_0_0_1`;

/** how many times each module's Component ran, by node name */
const renders: Record<string, number> = {};

/** the realm's own page manager, captured from inside the tree — the editor reaches it the same way */
let manager: PageManager | null = null;

function count(name: string): void {
  renders[name] = (renders[name] ?? 0) + 1;
}

/** every node carries its own id in settings, so a render can be attributed to the NODE */
const useNodeId = () => useSettings<{ id: string }>().id;

// leaf: renders its text, counts itself
const leaf = {
  Component: () => {
    const settings = useSettings<{ id: string; text: string }>();
    count(settings.id);
    return <span>{settings.text}</span>;
  },
};

// branch: the same, plus a slot — the children come through the protocol, as everywhere else
const branch = {
  Component: () => {
    count(useNodeId());
    return <div>{useChildren({ max: 'many' })}</div>;
  },
};

// one node also hands the harness the page manager of the realm it is rendered in
const probe = {
  Component: () => {
    count('probe');
    manager = useDi(PAGE_MANAGER_TOKEN);
    return null;
  },
};

const MODULES: Record<string, { Component: () => unknown }> = {
  [ref('branch')]: branch,
  [ref('leaf')]: leaf,
  [ref('probe')]: probe,
};

const node = (id: string, name: string, children: IModuleTreeNode[] = []): IModuleTreeNode => ({
  id, reference: ref(name), children, settings: { id, text: id },
});

/** the page: two independent branches, each with two leaves, plus the probe */
function page(): IPage {
  return {
    id: 'home',
    reference: ref('branch'), // the root's own Component is the app's, not a node's — never rendered here
    pattern: '/',
    children: [
      node('left', 'branch', [node('left-1', 'leaf'), node('left-2', 'leaf')]),
      node('right', 'branch', [node('right-1', 'leaf'), node('right-2', 'leaf')]),
      node('probe', 'probe'),
    ],
  };
}

/**
 * Settings edit the way the content model does it: a new object on the path to the node, the same
 * object everywhere else. Losing that identity is what would make the whole page re-render, so the
 * harness reproduces it exactly rather than hand-building a new tree.
 */
function withSettings(tree: IPage, id: string, settings: Record<string, unknown>): IPage {
  const transform = <T extends IModuleTreeNode>(current: T): T => {
    if (current.id === id) return { ...current, settings };
    let changed = false;
    const children = (current.children ?? []).map((child) => {
      const next = transform(child);
      if (next !== child) changed = true;
      return next;
    });
    return changed ? { ...current, children } : current;
  };
  return transform(tree);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

/** waits for what the render actually produced — a fixed delay is a race on a busy machine */
async function waitFor(what: string, done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (done()) return;
    await tick();
  }
  throw new Error(`timeout waiting for ${what}`);
}

export async function run(): Promise<{ mounted: Record<string, number>; afterEdit: Record<string, number> }> {
  (globalThis as unknown as Record<string, unknown>)[MODULES_HOLDER_GLOBAL] = {
    getModule: (reference: string) => (MODULES[reference] ? { reference, module: MODULES[reference] } : undefined),
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const tree = page();
  createRoot(host).render(<DefaultRootComponent moduleTreeNode={tree} />);
  // the LAST node of the tree on screen means every one before it is too, and the probe has by
  // then handed over the manager
  await waitFor('the page to mount', () => manager !== null && host.textContent!.includes('right-2'));
  await tick();
  const mounted = { ...renders };

  // ONE node's settings change — the live update the editor sends on every keystroke
  manager!.setCurrentPage(withSettings(tree, 'left-1', { id: 'left-1', text: 'typed' }));
  await waitFor('the edit to land', () => host.textContent!.includes('typed'));
  await tick();
  const afterEdit: Record<string, number> = {};
  for (const [name, total] of Object.entries(renders)) afterEdit[name] = total - (mounted[name] ?? 0);
  return { mounted, afterEdit };
}
