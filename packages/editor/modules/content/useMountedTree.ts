// Hosting someone else's UI: one mounted application per panel, handed a new tree when the panel's
// subject changes (ADR-0034). The editor never renders a foreign facet with its own react — it
// finds the ROOT module that knows how, gives it an element and a tree, and stays out of it.
//
// Shared by the two panels that host: the palette's preview bubble and the inspector's settings
// form. Both want the same thing — mount once, re-render on change, unmount with the panel — and
// the shape of what they mount is the only difference.
import { useEffect, useRef, useState } from 'react';
import { useDi } from '@distrojs/react/di';
import { IModulesHolder, MODULES_HOLDER_TOKEN } from '@distrojs/runtime/client';
import type { IMountHandle, IRootComponentModule } from '@distrojs/react';
import type { IModuleTreeNode } from '@distrojs/core';

/** what a HOST shows in place of anything it mounted that failed to render */
export const HOST_FALLBACK = '_ns_distrojs-editor_t_component_n_hostFallback_v_0_0_1';

export interface IMountSpec {
  /** the root module that will mount this tree — its binding is what actually renders */
  readonly rootReference: string;
  readonly tree: IModuleTreeNode;
  /**
   * Contracts for what is being mounted, by string name. Read ONCE, at mount: a contract is a
   * store the host keeps for the panel's lifetime, not a value that arrives with each tree.
   */
  readonly host?: Readonly<Record<string, unknown>>;
}

/** the synthetic page a host mounts: its root, its fallback, and the subject inside */
export function hostedPage(rootReference: string, children: readonly IModuleTreeNode[]): IModuleTreeNode {
  return {
    id: '__hosted',
    reference: rootReference,
    children: children as IModuleTreeNode[],
    ...{ pattern: '/', fallback: HOST_FALLBACK },
  };
}

export async function loadModule(holder: IModulesHolder, reference: string) {
  const loaded = holder.loadModule ? await holder.loadModule(reference) : holder.getModule(reference);
  return loaded?.error ? undefined : loaded;
}

/**
 * Keeps ONE application in the element the returned ref points at. A new tree is handed over
 * (IMountHandle.render); only a different ROOT — a provider on another binding — is worth
 * building a new application for.
 */
export function useMountedTree(spec: IMountSpec | null): {
  ref: React.MutableRefObject<HTMLDivElement | null>;
  failed: boolean;
} {
  const holder = useDi(MODULES_HOLDER_TOKEN);
  const ref = useRef<HTMLDivElement | null>(null);
  const app = useRef<{ root: string; element: HTMLElement; handle: IMountHandle } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!spec || !ref.current) return undefined;
    let alive = true;
    void (async () => {
      try {
        // A panel that had nothing to show unmounted its host element, and react gave it a NEW one
        // when there was something again — an application left pointing at the old one writes into
        // a node no longer in the document, which looks exactly like a form that renders nothing.
        // A different ROOT (a provider on another binding) is the other reason to start over.
        if (app.current && (app.current.root !== spec.rootReference || app.current.element !== ref.current)) {
          app.current.handle.unmount();
          app.current = null;
        }
        if (app.current) {
          app.current.handle.render(spec.tree);
          return;
        }
        // the fallback rides along: the tree renderer reads it from the holder WITHOUT loading
        // (it must not throw while handling an error), so it has to be there before anything fails
        const [root] = await Promise.all([
          loadModule(holder, spec.rootReference),
          loadModule(holder, HOST_FALLBACK),
        ]);
        const module = root?.module as IRootComponentModule | undefined;
        if (typeof module?.mount !== 'function') {
          throw new Error(`host: ${spec.rootReference} cannot mount anything`);
        }
        if (!alive || !ref.current) return;
        app.current = {
          root: spec.rootReference,
          element: ref.current,
          handle: module.mount(ref.current, { tree: spec.tree, host: spec.host }),
        };
        if (alive) setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [holder, spec]);

  useEffect(() => () => {
    app.current?.handle.unmount();
    app.current = null;
  }, []);

  return { ref, failed };
}
