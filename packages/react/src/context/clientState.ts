// Client/hydration state WITHOUT a context: none of it is tree-scoped data.
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { getIsClient } from '@distrojs/runtime/client';

/** a realm fact, not a render fact — constant for the life of the session */
export function useIsClient(): boolean {
  return getIsClient();
}

/** true until the CALLER's own mount effect has fired */
export function useIsFirstRender(): () => boolean {
  const first = useRef(true);
  useEffect(() => {
    first.current = false;
  }, []);
  return useCallback(() => first.current, []);
}

const subscribeNever = () => () => {};
const yes = () => true;
const no = () => false;

/**
 * The hydration gate: false on the server and during the hydration MIRROR PASS, true after the
 * component mounted. The canonical useSyncExternalStore shape — react itself re-checks the
 * snapshot after hydration and re-renders the subscriber, which is exactly what lets a HOLE (a
 * node the server did not render) fill in even under an unchanged memoized parent.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(subscribeNever, yes, no);
}
