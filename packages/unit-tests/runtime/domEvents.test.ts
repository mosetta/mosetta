// The window-event bus. What is worth pinning is the realm rule: the event a target receives must
// have been built by that target's own window — the mistake this class exists to make impossible.
import { describe, expect, it, vi } from 'vitest';
import { DomEventBus } from '../../runtime/src/domEvents';

/** the smallest thing that behaves like a window for this purpose */
function fakeWindow() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const built: unknown[] = [];
  return {
    built,
    // the constructor OF THIS WINDOW: an event from anywhere else must never reach dispatch
    CustomEvent: class {
      constructor(readonly type: string, readonly init: { detail: unknown }) {
        built.push(this);
      }
    },
    dispatchEvent(event: { type: string; init: { detail: unknown } }) {
      if (!built.includes(event)) throw new TypeError('parameter 1 is not of type Event');
      for (const listener of listeners.get(event.type) ?? []) listener({ detail: event.init.detail });
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
}

// a stand-in window: substituting the platform is the point of the constructor parameter
const busOf = (host: ReturnType<typeof fakeWindow>) => new DomEventBus(host as unknown as Window & typeof globalThis);

describe('DomEventBus', () => {
  it('delivers the detail to whoever is listening', () => {
    const host = fakeWindow();
    const heard = vi.fn();
    busOf(host).on<{ slot: string }>('dock-focus', heard);
    busOf(host).emit('dock-focus', { slot: 'palette' });
    expect(heard).toHaveBeenCalledWith({ slot: 'palette' });
  });

  it('builds the event with the target window — the realm rule this class exists for', () => {
    const host = fakeWindow();
    busOf(host).emit('dock-focus', { slot: 'canvas' });
    expect(host.built, 'the event came from the target\'s own constructor').toHaveLength(1);
    // proof the fake is strict about it: an event from a FOREIGN realm is refused, exactly as a
    // real EventTarget refuses one
    expect(() => host.dispatchEvent({ type: 'dock-focus', init: { detail: null } }))
      .toThrow(TypeError);
  });

  it('the subscription can be taken back', () => {
    const host = fakeWindow();
    const heard = vi.fn();
    const stop = busOf(host).on('dock-focus', heard);
    stop();
    busOf(host).emit('dock-focus', { slot: 'palette' });
    expect(heard).not.toHaveBeenCalled();
  });

  it('one window, many listeners', () => {
    const host = fakeWindow();
    const first = vi.fn();
    const second = vi.fn();
    busOf(host).on('dock-focus', first);
    busOf(host).on('dock-focus', second);
    busOf(host).emit('dock-focus', { slot: 'tree' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
