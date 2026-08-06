import { useCallback, useSyncExternalStore } from 'react';
import { useDi } from '@distrojs/react/di';
import { PAGE_MANAGER_TOKEN, PageManager } from '@distrojs/runtime/client';
import type { IPage } from '@distrojs/core';

// the manager itself is framework-agnostic and lives in @distrojs/runtime;
// this entry keeps only the react-facing hooks
//
// SUBSCRIBED, not read once: the page is swappable (see PageManager — live composition in the
// editor's preview), and a reader that only sampled it would keep rendering the tree the
// application was born with. On the server the same snapshot answers both passes, so a server
// render is unaffected.
export function usePageOf(manager: PageManager): IPage {
  const snapshot = useCallback(() => manager.getCurrentPage(), [manager]);
  return useSyncExternalStore(manager.subscribe, snapshot, snapshot);
}

export function usePage(): IPage {
  return usePageOf(useDi(PAGE_MANAGER_TOKEN));
}

/**
 * One value out of the page, for readers that need a flag rather than the tree. Subscribing to the
 * whole page to read one field means re-rendering on every live update — including the ones that
 * changed a node somewhere else entirely.
 *
 * `select` must be a stable function (module scope), and must return something comparable by
 * Object.is: a primitive, or a value the page itself holds.
 */
export function usePageValue<TValue>(select: (page: IPage) => TValue): TValue {
  const manager = useDi(PAGE_MANAGER_TOKEN);
  const snapshot = useCallback(() => select(manager.getCurrentPage()), [manager, select]);
  return useSyncExternalStore(manager.subscribe, snapshot, snapshot);
}
