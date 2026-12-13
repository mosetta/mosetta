// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IPageDoc } from '@mosetta/content';
import { useDi, usePreviewType, useSettings } from '@mosetta/react';
import { REF_VIEWS_TOKEN } from '@mosetta/runtime/client';
import { ClientPreviewFrameHost, LocalTilesHolder } from '../src/embedded';
import type { TPreviewCommand, TPreviewEvent } from '../tiles/previewBridge/previewBridgeCommon';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const title = 'demo@1.0.0/title';
const bridge = 'demo@1.0.0/bridge';
const doc: IPageDoc = {
  id: 'home', reference: 'demo@1.0.0/root', pattern: '/',
  children: [{ id: 'heading', reference: title, settings: { text: 'First' }, children: [] }],
};

function Heading() {
  const { text } = useSettings<{ text: string }>();
  const views = useDi(REF_VIEWS_TOKEN);
  const state = useSyncExternalStore(views.subscribe, views.snapshot);
  return createElement('button', { 'data-preview': usePreviewType() }, text, state.suffix as string);
}

function Landing() {
  return useSettings<{ landing?: boolean }>().landing ? createElement('span', null, 'Drop here') : null;
}

function host(): ClientPreviewFrameHost {
  return new ClientPreviewFrameHost(new LocalTilesHolder({
    [title]: { Component: Heading },
    [bridge]: { Component: Landing },
  }), bridge);
}

function nextEvent(port: MessagePort, type: TPreviewEvent['t']): Promise<TPreviewEvent> {
  return new Promise((resolve) => {
    const receive = (message: MessageEvent<TPreviewEvent>): void => {
      if (message.data.t !== type) return;
      port.removeEventListener('message', receive);
      resolve(message.data);
    };
    port.addEventListener('message', receive);
    port.start();
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('embedded preview frame', () => {
  it('does not open a channel when the frame has no document yet', () => {
    const connect = vi.fn();
    const release = host().mount(document.createElement('iframe'), doc, connect);
    expect(connect).not.toHaveBeenCalled();
    expect(release).not.toThrow();
  });

  it('copies styles, renders a local tile, exchanges updates with the canvas and detaches the preview', async ({ onTestFinished }) => {
    const style = document.createElement('style');
    style.textContent = 'button { font-weight: bold; }';
    const frame = document.createElement('iframe');
    onTestFinished(() => {
      frame.remove();
      style.remove();
    });
    document.head.append(style);
    document.body.append(frame);
    const target = frame.contentDocument!;
    target.body.textContent = 'Stale content';
    // jsdom has no layout engine. Supply a rectangle only on ranges created in this frame.
    const makeRange = target.createRange.bind(target);
    vi.spyOn(target, 'createRange').mockImplementation(() => Object.assign(makeRange(), {
      getBoundingClientRect: () => new DOMRect(5, 10, 100, 25),
    }));

    let port!: MessagePort;
    let release!: () => void;
    act(() => {
      release = host().mount(frame, doc, (connection) => {
        port = connection;
      });
    });
    const send = async (command: TPreviewCommand): Promise<void> => {
      await act(async () => {
        const measured = nextEvent(port, 'geometry');
        port.postMessage(command);
        await measured;
        // A geometry event from the previous render may already be queued. A second
        // measurement is ordered after our command on the same MessagePort.
        const settled = nextEvent(port, 'geometry');
        port.postMessage({ t: 'measure' });
        await settled;
      });
    };

    try {
      expect(target.head.querySelector('style:last-child')?.textContent).toBe(style.textContent);
      expect(target.head.contains(style)).toBe(false);
      expect(target.body.textContent).toBe('First');
      const button = target.querySelector('button')!;
      expect(button.dataset.preview).toBe('fullApp');
      const picked = nextEvent(port, 'pick');
      button.click();
      await expect(picked).resolves.toMatchObject({ nodeId: 'heading', ctrl: false });
      await send({ t: 'page', page: { ...doc, children: [{ ...doc.children[0], settings: { text: 'Next' } }] } });
      expect(target.body.textContent).toBe('Next');
      await send({ t: 'views', views: { suffix: '!' } });
      expect(target.body.textContent).toBe('Next!');
      await send({ t: 'landing', at: { parentId: 'home', index: 0, slot: 'default' } });
      expect(target.body.textContent).toBe('Drop hereNext!');
      await send({ t: 'landing', at: null });
      expect(target.body.textContent).toBe('Next!');
      expect(doc.children[0].settings).toEqual({ text: 'First' });
    } finally {
      await act(async () => {
        release();
        await Promise.resolve();
      });
    }
    expect(target.body.textContent).toBe('');
    expect(document.head.contains(style)).toBe(true);
  });
});
