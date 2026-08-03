/**
 * Window-level custom events, built in the realm they are dispatched to.
 *
 * Take this instead of reaching for `new CustomEvent(...)` directly. An Event constructed in one
 * realm is not an Event to a target in another — an iframe, a preview, jsdom under node — and the
 * failure surfaces as a TypeError inside `dispatchEvent`, far from the code that picked the
 * constructor. The rule is easy to state and easy to forget, so it lives here once: the event is
 * built by the very window it is sent to.
 *
 * The window is a constructor parameter, so a test hands over a fake one instead of patching
 * globals; left out, it is read from the environment at call time (a module may well be evaluated
 * on the server, where there is no window at all).
 */
export class DomEventBus {
  // `Window & typeof globalThis` and not a bare Window: the event CONSTRUCTORS live on the global
  // scope of that window, and they are the whole point of this class
  constructor(private readonly host?: Window & typeof globalThis) {}

  /** send `detail` to everyone listening for `type` on this window */
  emit<TDetail>(type: string, detail: TDetail): void {
    const target = this.target();
    target.dispatchEvent(new target.CustomEvent(type, { detail }));
  }

  /** listen for `type`; the returned callback stops listening */
  on<TDetail>(type: string, listener: (detail: TDetail) => void): () => void {
    const target = this.target();
    const handler = (event: Event): void => listener((event as CustomEvent<TDetail>).detail);
    target.addEventListener(type, handler);
    return () => target.removeEventListener(type, handler);
  }

  private target(): Window & typeof globalThis {
    return this.host ?? window;
  }
}

/** the ambient window's bus — for modules that have no reason to own one */
export const windowEvents = new DomEventBus();
