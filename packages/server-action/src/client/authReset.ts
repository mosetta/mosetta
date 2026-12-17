// Browser auth-change and bfcache reset helpers for client-side ServerAction caching.
// Uses window-scoped constructors (realm-safe) and unrefs BroadcastChannel in Node/jsdom.

export const AUTH_CHANGE_EVENT = 'mosetta:auth-change';
export const AUTH_CHANGE_CHANNEL = 'mosetta:auth';

export interface IAuthChangeDetail {
  readonly userId?: string | null;
}

interface IUnreffableChannel {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
  unref?: () => void;
}

interface IBrowserAuthWindow {
  addEventListener?(type: string, listener: (event: Event) => void): void;
  removeEventListener?(type: string, listener: (event: Event) => void): void;
  dispatchEvent?(event: Event): boolean;
  CustomEvent?: new <T>(type: string, init?: CustomEventInit<T>) => CustomEvent<T>;
  BroadcastChannel?: new (name: string) => IUnreffableChannel;
}

function browserWindow(): IBrowserAuthWindow | null {
  return typeof window !== 'undefined' ? window : null;
}

/**
 * Notifies all client `ServerDataManager` instances in the current tab and sibling tabs
 * that the signed-in user changed or signed out (`userId: null`), purging personal action caches.
 */
export function notifyAuthChange(userId?: string | null): void {
  const win = browserWindow();
  if (!win) return;
  const detail: IAuthChangeDetail = { userId: userId ?? null };
  if (typeof win.dispatchEvent === 'function' && typeof win.CustomEvent === 'function') {
    win.dispatchEvent(new win.CustomEvent<IAuthChangeDetail>(AUTH_CHANGE_EVENT, { detail }));
  }
  if (typeof win.BroadcastChannel === 'function') {
    try {
      const channel = new win.BroadcastChannel(AUTH_CHANGE_CHANNEL);
      channel.postMessage(detail);
      channel.close();
    } catch {
      // safe: BroadcastChannel may be blocked in sandboxed or opaque-origin contexts
    }
  }
}

/**
 * Attaches browser-only listeners that reset cached personal server-action queries on
 * `mosetta:auth-change`, cross-tab `BroadcastChannel` notifications, and bfcache `pageshow`.
 */
export function attachAuthResetListeners(onReset: (detail: IAuthChangeDetail | null) => void): () => void {
  const win = browserWindow();
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => {};
  }
  function onAuthEvent(event: Event): void {
    const detail = (event as CustomEvent<IAuthChangeDetail | null>).detail ?? null;
    onReset(detail);
  }
  function onPageShow(event: Event): void {
    if ((event as PageTransitionEvent).persisted) onReset(null);
  }
  win.addEventListener(AUTH_CHANGE_EVENT, onAuthEvent);
  win.addEventListener('pageshow', onPageShow);

  let channel: IUnreffableChannel | null = null;
  if (typeof win.BroadcastChannel === 'function') {
    try {
      channel = new win.BroadcastChannel(AUTH_CHANGE_CHANNEL);
      channel.unref?.();
      channel.onmessage = (msg) => {
        const detail = msg?.data && typeof msg.data === 'object' ? (msg.data as IAuthChangeDetail) : null;
        onReset(detail);
      };
    } catch {
      // safe: BroadcastChannel unavailable in sandboxed contexts; same-tab events still active
      channel = null;
    }
  }

  return () => {
    win.removeEventListener?.(AUTH_CHANGE_EVENT, onAuthEvent);
    win.removeEventListener?.('pageshow', onPageShow);
    if (channel) {
      channel.onmessage = null;
      channel.close();
      channel = null;
    }
  };
}
