/**
 * @doc useRouter
 *
 * The client router: `navigate(href)` moves to another page of the site in place — the document
 * is fetched as data and the page re-renders without a reload — `replace` does the same over the
 * current history entry, `back()` goes back, `pending` says a move is in flight, `href` is where
 * the router last moved. Where moves do not happen in place — the server, a preview in the editor,
 * a hosted mount — `active` is false and `navigate` answers false: the block then lets the browser
 * go (`useNavigate` in {@link useHref|addresses} does that for you). Most blocks need neither:
 * {@link Link} is an anchor that moves in place by itself.
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { INavigateOptions, IRouter, IRouterSnapshot } from '@mosetta/runtime/client';
import { useDi } from './di';

export interface IRouterHandle {
  /** moves happen in place here (false on the server, in a preview, in a hosted mount) */
  readonly active: boolean;
  /** a move is in flight */
  readonly pending: boolean;
  /** the address the router last moved to */
  readonly href: string;
  /** move to an address of the site; false when the router did not take it (the browser should) */
  navigate(href: string, options?: INavigateOptions): Promise<boolean>;
  /** the same, replacing the current history entry */
  replace(href: string, options?: Omit<INavigateOptions, 'replace'>): Promise<boolean>;
  back(): void;
}

/**
 * The client router (ADR-0051), the way Next hands one out: `navigate` moves to another page of
 * the site in place, `pending` says a move is in flight. Where moves do not happen in place —
 * the server, a preview realm, a hosted mount — `active` is false and `navigate` answers false:
 * a block that wants to go somewhere then lets the browser (or `useNavigate`, which loads whole).
 */
export function useRouter(): IRouterHandle {
  const router: IRouter = useDi(ROUTER_TOKEN);
  const snapshot = useCallback((): IRouterSnapshot => router.snapshot(), [router]);
  const { pending, href } = useSyncExternalStore(router.subscribe, snapshot, snapshot);
  return useMemo(() => ({
    active: router.active,
    pending,
    href,
    navigate: (target: string, options?: INavigateOptions) => router.navigate(target, options),
    replace: (target: string, options?: Omit<INavigateOptions, 'replace'>) => router.navigate(target, { ...options, replace: true }),
    back: () => router.back(),
  }), [router, pending, href]);
}
