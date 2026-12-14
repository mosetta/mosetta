// @vitest-environment jsdom
// The canvas viewport switch and the link that keeps the inspector on the blocks across a switch:
// the switch as a radiogroup, the author's choice shared by every canvas, and the rule that a
// measurement of another frame is not drawn until the page has been measured on this one.
import { act, createElement, useState } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DI_CONTAINER_TOKEN, DiContainer, GlobalScope } from '@mosetta/di';
import { ProvideDi, ProvideDiScope } from '@mosetta/react/internal';
import type { IPageDoc } from '@mosetta/content';
import { STALE_GEOMETRY_MS } from '../tiles/canvas/canvasOverlayModel';
import { Outline } from '../tiles/canvas/canvasInspectorBox';
import { usePreviewLink } from '../tiles/canvas/canvasPreviewLink';
import type { IPreviewLink } from '../tiles/canvas/canvasPreviewLink';
import type { IPreviewFrameHost } from '../tiles/canvas/previewFrameHost';
import { ViewportSwitch } from '../tiles/canvas/canvasViewportSwitch';
import { VIEWPORT_PRESET_TOKEN, VIEWPORT_STORAGE_KEY, ViewportPresetStore } from '../tiles/canvas/canvasViewportPresets';
import type { TViewportPreset } from '../tiles/canvas/canvasViewportPresets';
import { useCanvasViewportPreset } from '../tiles/canvas/useCanvasViewportPreset';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/** the platform's resize observer, as a handle the test turns when it wants the frame resized */
const resizeTurns: Array<() => void> = [];
class ResizeObserverShim {
  constructor(callback: () => void) {
    resizeTurns.push(callback);
  }

  observe(): void {}

  unobserve(): void {}

  disconnect(): void {}
}
(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverShim;

const mounted: Array<{ host: HTMLElement; root: Root }> = [];

function mount<P>(render: (props: P) => ReactElement, props: P): { host: HTMLElement; rerender: (next: P) => void } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ host, root });
  const show = (next: P): void => {
    act(() => root.render(render(next)));
  };
  show(props);
  return { host, rerender: show };
}

/** lets the message channel deliver what was posted, and React render what arrived */
const delivered = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setImmediate(resolve));
  });
};

afterEach(() => {
  for (const { host, root } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
  resizeTurns.length = 0;
  window.localStorage.clear();
  vi.useRealTimers();
});

describe('the viewport switch', () => {
  type TSwitchProps = { readonly start: TViewportPreset; readonly onPreset: (next: TViewportPreset) => void };

  /** the switch as its canvas holds it: the choice made in it is what it is drawn at next */
  function SwitchProbe({ start, onPreset }: TSwitchProps): ReactElement {
    const [preset, setPreset] = useState<TViewportPreset>(start);
    return createElement(ViewportSwitch, { preset, onPreset: (next: TViewportPreset) => {
      onPreset(next);
      setPreset(next);
    } });
  }

  const switchProbe = (props: TSwitchProps): ReactElement => createElement(SwitchProbe, props);

  const radios = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[role="radio"]')].map((radio) => ({
    id: radio.dataset.viewport,
    checked: radio.getAttribute('aria-checked'),
    tab: radio.tabIndex,
    name: radio.getAttribute('aria-label'),
    tip: radio.getAttribute('data-tooltip'),
  }));

  it('is a radiogroup of three named choices, the drawn one checked and the only one Tab reaches', () => {
    const { host } = mount(switchProbe, { start: 'mobile', onPreset: () => undefined });
    const group = host.querySelector('[role="radiogroup"]');
    expect(group?.getAttribute('aria-label')).toBe('Width of the preview');
    expect(radios(host)).toEqual([
      { id: 'desktop', checked: 'false', tab: -1, name: 'Desktop', tip: 'Desktop — the page as wide as this canvas' },
      { id: 'tablet', checked: 'false', tab: -1, name: 'Tablet', tip: 'Tablet — the page 768\u00A0px wide, the width of a tablet' },
      { id: 'mobile', checked: 'true', tab: 0, name: 'Mobile', tip: 'Mobile — the page 390\u00A0px wide, the width of a phone' },
    ]);
  });

  it('picks the choice under the pointer', () => {
    const onPreset = vi.fn();
    const { host } = mount(switchProbe, { start: 'desktop', onPreset });
    act(() => host.querySelector<HTMLElement>('[data-viewport="tablet"]')?.click());
    expect(onPreset.mock.calls).toEqual([['tablet']]);
  });

  it('walks the choices with the arrow keys, wrapping at either end, and Home and End reach the ends', () => {
    const onPreset = vi.fn();
    const { host } = mount(switchProbe, { start: 'desktop', onPreset });
    const press = (key: string): void => act(() => {
      host.querySelector('[role="radiogroup"]')?.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
    });
    press('ArrowRight');
    expect(onPreset.mock.calls, 'to the next one').toEqual([['tablet']]);
    expect(document.activeElement, 'and the focus is already on it').toBe(host.querySelector('[data-viewport="tablet"]'));
    press('ArrowDown');
    expect(onPreset.mock.calls.at(-1)).toEqual(['mobile']);
    press('ArrowRight');
    expect(onPreset.mock.calls.at(-1), 'past the last, back to the first').toEqual(['desktop']);
    press('ArrowLeft');
    expect(onPreset.mock.calls.at(-1), 'before the first, to the last').toEqual(['mobile']);
    press('Home');
    expect(onPreset.mock.calls.at(-1)).toEqual(['desktop']);
    press('End');
    expect(onPreset.mock.calls.at(-1)).toEqual(['mobile']);
    const before = onPreset.mock.calls.length;
    press('a');
    press('Tab');
    expect(onPreset.mock.calls.length, 'any other key is left to the page').toBe(before);
  });
});

describe('the viewport choice across the canvases of a workbench', () => {
  function CanvasProbe({ name }: { readonly name: string }): ReactElement {
    const { preset, select } = useCanvasViewportPreset();
    return createElement('div', { 'data-canvas': name, 'data-viewport': preset, onClick: () => select('mobile') });
  }

  function workbench(di: DiContainer, names: readonly string[]): ReactElement {
    return createElement(ProvideDi, { di },
      createElement(ProvideDiScope, { scope: GlobalScope.singleton() }, ...names.map((name) => createElement(CanvasProbe, { key: name, name }))));
  }

  it('is one choice: a pick in one canvas is drawn by them all, and remembered', () => {
    const di = new DiContainer();
    di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
    di.registerValueOfToken(VIEWPORT_PRESET_TOKEN, new ViewportPresetStore(window.localStorage));
    const { host, rerender } = mount((names: readonly string[]) => workbench(di, names), ['a', 'b']);
    expect([...host.querySelectorAll('[data-canvas]')].map((canvas) => canvas.getAttribute('data-viewport'))).toEqual(['desktop', 'desktop']);
    act(() => host.querySelector<HTMLElement>('[data-canvas="a"]')?.click());
    expect([...host.querySelectorAll('[data-canvas]')].map((canvas) => canvas.getAttribute('data-viewport'))).toEqual(['mobile', 'mobile']);
    expect(window.localStorage.getItem(VIEWPORT_STORAGE_KEY)).toBe('mobile');
    rerender(['a', 'b', 'c']);
    expect(host.querySelector('[data-canvas="c"]')?.getAttribute('data-viewport'), 'a canvas mounted after the pick').toBe('mobile');
  });

  it('is read from the page\u2019s localStorage where no store was registered', () => {
    window.localStorage.setItem(VIEWPORT_STORAGE_KEY, 'tablet');
    const di = new DiContainer();
    di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
    const { host } = mount((names: readonly string[]) => workbench(di, names), ['a']);
    expect(host.querySelector('[data-canvas]')?.getAttribute('data-viewport')).toBe('tablet');
    act(() => host.querySelector<HTMLElement>('[data-canvas]')?.click());
    expect(window.localStorage.getItem(VIEWPORT_STORAGE_KEY)).toBe('mobile');
  });
});

describe('the preview link across a switch of the viewport preset', () => {
  let link: IPreviewLink | null = null;
  let commands: unknown[] = [];
  let agent: MessagePort | null = null;

  const host: IPreviewFrameHost = {
    mount(_iframe: HTMLIFrameElement, _doc: IPageDoc, connect: (port: MessagePort) => void): () => void {
      const channel = new MessageChannel();
      connect(channel.port1);
      agent = channel.port2;
      agent.onmessage = (event: MessageEvent) => {
        commands.push(event.data);
      };
      return () => {
        agent?.close();
        agent = null;
      };
    },
  };

  const doc = { id: 'page', reference: 'x/component', children: [] } as unknown as IPageDoc;

  function LinkProbe({ preset }: { readonly preset: TViewportPreset }): ReactElement {
    link = usePreviewLink({ frameKey: 'frame', preset, onPick: () => undefined, onHover: () => undefined, onPointer: () => undefined, previewHost: host, initialDocRef: { current: doc } });
    const box = link.boxes[0];
    return createElement('div', { className: 'canvas-view__scroll' },
      createElement('div', { ref: link.sheetRef, className: 'canvas-view__sheet' },
        createElement('iframe', { ref: link.frameRef, title: 'preview' }),
        createElement('div', { ref: link.overlayRef, className: 'canvas-view__overlay', 'data-stale': link.stale ? 'stale' : 'fresh', 'data-connected': link.connected ? 'yes' : 'no' },
          createElement('div', { className: 'canvas-view__layer' }, box ? createElement(Outline, { box, kind: 'select' }) : null))));
  }

  const frame = (dom: HTMLElement) => dom.querySelector<HTMLElement>('.canvas-view__sheet')!;
  /** the frame takes another size: the page laid it out, and the resize observers report it */
  const laidOutAs = (dom: HTMLElement, width: number, height: number): void => {
    act(() => {
      Object.defineProperties(frame(dom), { clientWidth: { value: width, configurable: true }, clientHeight: { value: height, configurable: true } });
      for (const turn of [...resizeTurns]) turn();
    });
  };
  const measure = (viewport: { width: number; height: number }, box: { x: number; y: number; width: number; height: number }): Promise<void> => {
    agent!.postMessage({ t: 'geometry', boxes: [{ id: 'card', reference: 'x/card', depth: 0, ...box }], slots: [], viewport, scroll: { x: 0, y: 0 } });
    return delivered();
  };
  const outlineOf = (dom: HTMLElement) => dom.querySelector<HTMLElement>('[data-test-id="inspector-select-box"]');

  it('draws the boxes of the frame they were measured on, and waits through the switch for them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { host: dom, rerender } = mount((preset: TViewportPreset) => createElement(LinkProbe, { preset }), 'desktop');
    await delivered();
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-connected')).toBe('yes');
    // the frame as the page laid it out: 1081 wide, and the page measured on it
    laidOutAs(dom, 1081, 824);
    await measure({ width: 1081, height: 824 }, { x: 20, y: 30, width: 500, height: 80 });
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale')).toBe('fresh');
    expect(outlineOf(dom)?.style.transform).toBe('translate(20px, 30px)');
    expect(outlineOf(dom)?.style.width).toBe('500px');
    expect(link?.frameSize).toEqual({ width: 1081, height: 824 });
    commands = [];

    // the author picks Mobile: the boxes on hand describe a frame that is gone
    rerender('mobile');
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale'), 'hidden until the page is measured again').toBe('stale');
    await delivered();
    expect(commands.filter((command) => (command as { t: string }).t === 'measure').length, 'and the agent is asked to measure').toBeGreaterThan(0);

    // the frame takes the device's width
    laidOutAs(dom, 390, 824);
    expect(link?.frameSize).toEqual({ width: 390, height: 824 });
    // a measurement that was taken before the switch arrives late: it is not this frame's
    await measure({ width: 1081, height: 824 }, { x: 60, y: 70, width: 900, height: 120 });
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale'), 'still waiting').toBe('stale');

    // the measurement of the frame as it is now: drawn where it says
    await measure({ width: 390, height: 824 }, { x: 10, y: 15, width: 370, height: 60 });
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale')).toBe('fresh');
    expect(outlineOf(dom)?.style.transform).toBe('translate(10px, 15px)');
    expect(outlineOf(dom)?.style.width).toBe('370px');
  });

  it('takes a measurement a pixel off as the same frame — layout rounds, and the two sides may round apart', async () => {
    const { host: dom, rerender } = mount((preset: TViewportPreset) => createElement(LinkProbe, { preset }), 'tablet');
    await delivered();
    laidOutAs(dom, 768, 824);
    rerender('mobile');
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale')).toBe('stale');
    laidOutAs(dom, 390, 824);
    await measure({ width: 391, height: 823 }, { x: 0, y: 0, width: 391, height: 50 });
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale')).toBe('fresh');
  });

  it('stops waiting after a while: a page that never answers is shown what there is, not nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { host: dom, rerender } = mount((preset: TViewportPreset) => createElement(LinkProbe, { preset }), 'desktop');
    await delivered();
    laidOutAs(dom, 1081, 824);
    await measure({ width: 1081, height: 824 }, { x: 20, y: 30, width: 500, height: 80 });
    rerender('mobile');
    laidOutAs(dom, 390, 824);
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale')).toBe('stale');
    act(() => {
      vi.advanceTimersByTime(STALE_GEOMETRY_MS - 1);
    });
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale'), 'still waiting a moment before the limit').toBe('stale');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(dom.querySelector('.canvas-view__overlay')?.getAttribute('data-stale')).toBe('fresh');
  });

  it('measures the page again whenever the frame is resized — the author\u2019s window, or a panel beside it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { host: dom } = mount((preset: TViewportPreset) => createElement(LinkProbe, { preset }), 'desktop');
    await delivered();
    commands = [];
    laidOutAs(dom, 1081, 824);
    await delivered();
    expect(commands.filter((command) => (command as { t: string }).t === 'measure').length, 'at once').toBe(1);
    commands = [];
    laidOutAs(dom, 900, 700);
    expect(commands, 'a second resize inside the lull waits for it').toEqual([]);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    await delivered();
    expect(commands.filter((command) => (command as { t: string }).t === 'measure').length, 'and is measured at the end of it').toBe(1);
  });
});
