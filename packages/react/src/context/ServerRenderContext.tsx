import { createContext, useContext, useEffect, useState } from 'react';
import { ISsrFlags, isNodeServerRendered } from '@distrojs/runtime/client';
import type { IPage } from '@distrojs/core';
import { IWithChildren } from '../commonModels';
import { usePageValue } from './PageContext';

// Effective-ssr — the CLIENT half of the rule the server's closure walk applies
// (server router/closure.ts), SSR epic stage 4. A node is server-rendered iff the SHELL
// actually rendered the app (`ssrRendered` stamped into the page envelope — NOT the raw `ssr`
// flag: a preview or a degraded page carries ssr:true but arrives with an empty #root) and
// neither the node nor an ancestor opted out (ssr:false), is lazy, or is pinned to a foreign
// provider. Opting back in deeper is a no-op (no islands).
//
// The FIRST client render is the hydration MIRROR PASS: a node that was NOT server-rendered
// returns null until mount, so the first pass reproduces the server's HTML exactly — which is
// what lets startAndMount call hydrateRoot UNCONDITIONALLY (the shell case degenerates to
// "everything is a hole": nothing rendered ↔ empty #root, hydration is clean). After mount the
// holes fill in with a normal client render. The same gate runs ON THE SERVER (mounted is never
// true there — effects don't run): pruned branches render null, matching the closure exactly.

// inherited server-rendered-ness of the CURRENT branch (root value = the envelope's stamp)
export const inheritedServerRenderContext = createContext<boolean>(false);

// "the mount effect has fired" — DEFAULT TRUE: a renderer used outside a ModuleTreeRoot scope
// (e.g. the inspector's synthetic form node) must render immediately, not wait for a provider
// that never comes. The scope below provides the real false→true two-pass.
export const mountedContext = createContext<boolean>(true);

/** the stamp is written once, by the shell — a scope has no business re-rendering for anything else */
const selectSsrRendered = (page: IPage): boolean => (page as { ssrRendered?: unknown }).ssrRendered === true;

export function ServerRenderScope({ children }: IWithChildren) {
  const enabled = usePageValue(selectSsrRendered);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return (
    <mountedContext.Provider value={mounted}>
      <inheritedServerRenderContext.Provider value={enabled}>
        {children}
      </inheritedServerRenderContext.Provider>
    </mountedContext.Provider>
  );
}

// the per-node gate: null during the mirror pass for holes; children inherit the branch state
export function useServerRenderGate(node: ISsrFlags): { hole: boolean; rendered: boolean } {
  const inherited = useContext(inheritedServerRenderContext);
  const mounted = useContext(mountedContext);
  const rendered = isNodeServerRendered(node, inherited);
  return { hole: !rendered && !mounted, rendered };
}
