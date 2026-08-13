// The window-event bus. What is worth pinning is the realm rule: the event a target receives must
// have been built by that target's own window — the mistake this class exists to make impossible.
// Beside it, the address-bar face: QueryParams writes with the MINIMAL encoder (the query-legal
// punctuation stays raw — the dock arrangement grammar depends on a readable address), reads with
// the standard URLSearchParams, and survives a throttled replaceState.
import { describe, expect, it, vi } from 'vitest';
import { DomEventBus, queryParamsOf } from '../../runtime/src/domEvents';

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

/** the smallest thing that behaves like a window's address bar for this purpose */
function fakeAddress(initialHref: string) {
  const host = {
    URL,
    URLSearchParams,
    location: { href: initialHref, search: new URL(initialHref).search },
    history: {
      state: null as unknown,
      replaceState(_state: unknown, _title: string, href: string) {
        host.writes.push(href);
        host.location.href = href;
        host.location.search = new URL(href).search;
      },
    },
    writes: [] as string[],
  };
  return host;
}

const queryOf = (host: ReturnType<typeof fakeAddress>) => queryParamsOf(host as unknown as Window & typeof globalThis)!;

describe('QueryParams (the address-bar face)', () => {
  it('the arrangement grammar lands RAW — none of its characters percent-encode', () => {
    const host = fakeAddress('http://localhost/draft');
    const wire = '20:(60:tree,palette),1*0!~2*0,settings;_ns_x_t_component_n_canvas_v_0_0_1';
    queryOf(host).set('workbench', wire);
    expect(host.location.href).toBe(`http://localhost/draft?workbench=${wire}`);
    expect(queryOf(host).get('workbench')).toBe(wire);
  });

  it('characters that MUST encode still round-trip (and a raw + never sneaks in)', () => {
    const host = fakeAddress('http://localhost/draft');
    const tricky = 'a&b=c#d %e+f~g';
    queryOf(host).set('q', tricky);
    expect(host.location.href.includes('#'), 'no raw hash — it would truncate the query').toBe(false);
    expect(host.location.href.includes('+'), 'no raw plus — it form-decodes to a space').toBe(false);
    expect(queryOf(host).get('q')).toBe(tricky);
  });

  it('neighbours survive a write, and null takes the parameter out', () => {
    const host = fakeAddress('http://localhost/draft?canvas=component:1__home__abc~component:2__home__def');
    queryOf(host).set('workbench', 'tree,settings');
    expect(queryOf(host).get('canvas'), 'the canvas parameter rode along').toBe('component:1__home__abc~component:2__home__def');
    queryOf(host).set('workbench', null);
    expect(queryOf(host).get('workbench')).toBe(null);
    expect(host.location.href.includes('workbench')).toBe(false);
  });

  it('an unchanged address is not rewritten', () => {
    const host = fakeAddress('http://localhost/draft?workbench=tree');
    queryOf(host).set('workbench', 'tree');
    expect(host.writes).toHaveLength(0);
  });

  it('a throttled replaceState (it throws) is survived — the address is convenience, not correctness', () => {
    const host = fakeAddress('http://localhost/draft');
    host.history.replaceState = () => {
      throw new Error('Attempt to use history.replaceState() more than 100 times per 30 seconds');
    };
    expect(() => queryOf(host).set('workbench', 'tree')).not.toThrow();
  });
});
