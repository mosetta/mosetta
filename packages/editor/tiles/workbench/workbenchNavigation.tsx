// Workbench navigation feedback, shallow list fast-path, race protection, hover prefetch, and error recovery.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Errors } from '@mosetta/core';
import { DOCUMENT_QUERY_PARAM } from '@mosetta/core/internal';
import type { IRouteMatch } from '@mosetta/core';
import type { IRouter } from '@mosetta/runtime/client';
import type { IProjectInfo } from './projectInfo';
import type { TWorkbenchView } from './workbenchAddress';
import { SIDEBAR_PINNED_KEY, WorkbenchFlags } from './workbenchIcons';
import './workbenchNavigation.css';

export { WorkbenchNavOverlays } from './workbenchNavOverlays';

/** Delay before showing the main-pane skeleton so quick transitions never flash. */
export const SLOW_NAVIGATION_MS = 250;

const LIST_VIEW_KINDS = new Set<TWorkbenchView['view']>([
  'list', 'distributions', 'api', 'scopes', 'people', 'roles', 'secrets',
]);

export interface INavigationError {
  readonly href: string;
  readonly target: TWorkbenchView;
  readonly message: string;
}

export interface IWorkbenchNavigation {
  readonly pending: boolean;
  readonly slow: boolean;
  readonly pendingHref: string | null;
  readonly error: INavigationError | null;
  navigate(href: string, target: TWorkbenchView): Promise<boolean>;
  prefetch(href: string, target: TWorkbenchView): void;
  retry(): void;
  goBack(): void;
  dismissError(): void;
}

/** Pure policy helpers for Workbench navigation transitions and shallow-routing eligibility. */
export class WorkbenchNavPolicy {
  static isListSection(view: TWorkbenchView): boolean {
    return LIST_VIEW_KINDS.has(view.view);
  }

  /**
   * True only when already mounted on the single-segment workbenchList page (e.g. `/workbench/{kind}`,
   * never a catch-all `/workbench/{...rest}` home page) and switching to another list section.
   */
  static canUseShallow(currentPattern: string | null | undefined, currentView: TWorkbenchView, targetView: TWorkbenchView): boolean {
    if (!currentPattern || currentPattern.includes('...')) return false;
    return WorkbenchNavPolicy.isListSection(currentView) && WorkbenchNavPolicy.isListSection(targetView);
  }

  static normalizeHref(href: string, origin = 'https://workbench.invalid'): string {
    try {
      const url = new URL(href, origin);
      return `${url.pathname}${url.search}`;
    } catch {
      // fallback: unparseable relative href compares as-is
      return href;
    }
  }

  static matchesPending(href: string, pendingHref: string | null): boolean {
    if (!pendingHref) return false;
    return WorkbenchNavPolicy.normalizeHref(href) === WorkbenchNavPolicy.normalizeHref(pendingHref);
  }

  static prefetchKey(target: TWorkbenchView): string | null {
    if (target.view === 'home') return 'home';
    if (target.view === 'telemetry') return 'telemetry';
    if (WorkbenchNavPolicy.isListSection(target)) return 'list';
    return null;
  }

  static domainHrefOf(project: IProjectInfo): string | null {
    const site = project.host.split('.')[0];
    return project.platformOrigin && site ? `${project.platformOrigin}/sites/${encodeURIComponent(site)}/domain` : null;
  }
}

export interface ISidebarLayout {
  readonly pinned: boolean;
  readonly compact: boolean;
  readonly setCompact: (compact: boolean) => void;
  readonly onPinned: (pinned: boolean) => void;
}

export function useSidebarLayout(editor: boolean): ISidebarLayout {
  const [pinned, setPinned] = useState(() => WorkbenchFlags.read(SIDEBAR_PINNED_KEY, false));
  const [compact, setCompact] = useState(() => !pinned && (editor || window.innerWidth <= 640));
  const [wasEditor, setWasEditor] = useState(editor);
  if (wasEditor !== editor) {
    setWasEditor(editor);
    if (!pinned) setCompact(editor || window.innerWidth <= 640);
  }
  useEffect(() => {
    if (pinned || editor) return undefined;
    const narrow = window.matchMedia?.('(max-width: 640px)');
    const update = (event: MediaQueryListEvent): void => setCompact(event.matches);
    narrow?.addEventListener('change', update);
    return () => narrow?.removeEventListener('change', update);
  }, [pinned, editor]);
  const onPinned = useCallback((next: boolean): void => {
    setPinned(next);
    WorkbenchFlags.write(SIDEBAR_PINNED_KEY, next);
    if (next) setCompact(false);
  }, []);
  return { pinned, compact, setCompact, onPinned };
}

const noSubscription = (): (() => void) => () => undefined;
const neverPending = (): boolean => false;

interface IModulesHolder {
  prepare?(tree: unknown): Promise<void>;
}

function modulesHolderOf(): IModulesHolder | null {
  const host = globalThis as Record<string, unknown>;
  const candidate = host.__mosettaModules__ as IModulesHolder | undefined;
  return candidate && typeof candidate.prepare === 'function' ? candidate : null;
}

function warmCrossPageRoute(href: string, key: string, warmed: Set<string>): void {
  warmed.add(key);
  try {
    const url = new URL(href, window.location.href);
    if (url.origin !== window.location.origin) return;
    url.hash = '';
    url.searchParams.set(DOCUMENT_QUERY_PARAM, '1');
    void fetch(url.href, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) return;
        const doc: unknown = await res.json();
        await modulesHolderOf()?.prepare?.(doc);
      })
      .catch(() => {
        // safe: best-effort hover warmup; next click performs standard navigation
        warmed.delete(key);
      });
  } catch {
    // safe: ignore invalid href during hover warmup
    warmed.delete(key);
  }
}

interface IBrowserNavigationEvent {
  readonly destination?: { readonly url?: string };
}

interface IBrowserNavigationApi {
  readonly transition?: unknown;
  addEventListener?(type: string, listener: (event: IBrowserNavigationEvent) => void): void;
  removeEventListener?(type: string, listener: (event: IBrowserNavigationEvent) => void): void;
}

function browserNavigationApi(): IBrowserNavigationApi | null {
  if (typeof window === 'undefined') return null;
  const nav = (window as unknown as { navigation?: IBrowserNavigationApi }).navigation;
  return nav && typeof nav.addEventListener === 'function' ? nav : null;
}

function useBrowserNavigationPending(): { readonly pending: boolean; readonly href: string | null } {
  const [state, setState] = useState<{ readonly pending: boolean; readonly href: string | null }>({ pending: false, href: null });
  useEffect(() => {
    const api = browserNavigationApi();
    if (!api) return undefined;
    const onNavigate = (event: IBrowserNavigationEvent): void => {
      const url = event.destination?.url;
      setState({ pending: true, href: typeof url === 'string' ? url : null });
    };
    const onDone = (): void => setState({ pending: false, href: null });
    api.addEventListener?.('navigate', onNavigate);
    api.addEventListener?.('navigatesuccess', onDone);
    api.addEventListener?.('navigateerror', onDone);
    return () => {
      api.removeEventListener?.('navigate', onNavigate);
      api.removeEventListener?.('navigatesuccess', onDone);
      api.removeEventListener?.('navigateerror', onDone);
    };
  }, []);
  return state;
}

export function useWorkbenchNavigation(options: {
  readonly route: IRouteMatch | null;
  readonly view: TWorkbenchView;
  readonly router: IRouter | null;
  readonly slowDelayMs?: number;
  readonly prefetchReady?: boolean;
  readonly isBusy?: () => boolean;
}): IWorkbenchNavigation {
  const { route, view, router, slowDelayMs = SLOW_NAVIGATION_MS, prefetchReady = true, isBusy } = options;
  const subscribeRouter = useCallback((listener: () => void) => (router ? router.subscribe(listener) : noSubscription()), [router]);
  const readRouterPending = useCallback(() => (router ? router.snapshot().pending : false), [router]);
  const routerPending = useSyncExternalStore(subscribeRouter, readRouterPending, neverPending);
  const browserNav = useBrowserNavigationPending();

  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<INavigationError | null>(null);
  const genRef = useRef(0);
  const warmedRef = useRef<Set<string>>(new Set());
  const effectivePendingHref = pendingHref ?? (browserNav.pending ? browserNav.href : null);
  const pending = routerPending || browserNav.pending || pendingHref !== null;

  useEffect(() => {
    if (!pending) {
      setSlow(false);
      return undefined;
    }
    const timer = setTimeout(() => setSlow(true), slowDelayMs);
    return () => clearTimeout(timer);
  }, [pending, slowDelayMs]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onPopState = (): void => {
      genRef.current += 1;
      setPendingHref(null);
      setError(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback(async (href: string, target: TWorkbenchView): Promise<boolean> => {
    const gen = ++genRef.current;
    setError(null);
    if (!router?.active) {
      if (typeof window !== 'undefined') window.location.assign(href);
      return false;
    }
    const shallow = WorkbenchNavPolicy.canUseShallow(route?.pattern, view, target);
    setPendingHref(href);
    try {
      let taken = await router.navigate(href, shallow ? { shallow: true } : undefined);
      if (shallow && !taken && gen === genRef.current) taken = await router.navigate(href);
      if (gen !== genRef.current) return false;
      if (!taken) {
        setError({ href, target, message: 'This section could not be opened.' });
        return false;
      }
      return true;
    } catch (caught: unknown) {
      if (gen !== genRef.current) return false;
      setError({ href, target, message: Errors.toError(caught).message });
      return false;
    } finally {
      if (gen === genRef.current) setPendingHref(null);
    }
  }, [router, route?.pattern, view]);

  const prefetch = useCallback((href: string, target: TWorkbenchView): void => {
    if (!prefetchReady || isBusy?.()) return;
    if (!router?.active || typeof window === 'undefined') return;
    if (WorkbenchNavPolicy.canUseShallow(route?.pattern, view, target)) return;
    const key = WorkbenchNavPolicy.prefetchKey(target);
    if (!key || warmedRef.current.has(key)) return;
    warmCrossPageRoute(href, key, warmedRef.current);
  }, [prefetchReady, isBusy, router?.active, route?.pattern, view]);

  const retry = useCallback((): void => {
    if (error) void navigate(error.href, error.target);
  }, [error, navigate]);

  const goBack = useCallback((): void => {
    genRef.current += 1;
    setPendingHref(null);
    setError(null);
    if (router?.active) router.back();
    else if (typeof window !== 'undefined') window.history.back();
  }, [router]);

  const dismissError = useCallback((): void => setError(null), []);

  return { pending, slow, pendingHref: effectivePendingHref, error, navigate, prefetch, retry, goBack, dismissError };
}
