// The editor↔preview conversation, driven in jsdom: the agent's greeting, the channel the editor
// hands back, and everything that flows over it afterwards — geometry, hover, picks, and the
// arming switch that decides whether a click selects a block or reaches the application.
//
// jsdom has no layout engine, so the numbers here come from a stubbed getBoundingClientRect: what
// is pinned is the PLUMBING (who is measured, what is filtered out, what reaches the editor), not
// the geometry itself — that one only a real browser can answer.
import { MessageChannel } from 'node:worker_threads';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PreviewAgent } from '../../editor/modules/previewBridge/previewAgent';
import { PREVIEW_HELLO, PREVIEW_PORT, PREVIEW_PROTOCOL_VERSION } from '../../editor/modules/previewBridge/previewBridgeCommon';

const PAGE = `<!doctype html><html><body>
  <div data-distro-node="node-1" class="_ns_shop_t_component_n_card_v_0_0_1" data-rect="10,20,300,120">
    <section id="inside"><a id="link" href="/elsewhere">go</a></section>
  </div>
  <div data-distro-node="node-2" class="_ns_shop_t_component_n_empty_v_0_0_1">
    <span id="invisible"></span>
  </div>
</body></html>`;

describe('preview bridge protocol (agent side, jsdom)', () => {
  let dom = null;
  let agent = null;
  let greetings = [];
  let events = [];
  let editorPort = null;

  // long enough for a jsdom animation frame (measurements are coalesced into one) plus the port's
  // own delivery turns
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  /** the editor's half: answer a greeting with one end of a fresh channel */
  const connect = async () => {
    // node's channel — jsdom ships none; the agent only ever touches the port's web surface
    const channel = new MessageChannel();
    channel.port1.onmessage = (message) => events.push(message.data);
    editorPort = channel.port1;
    const offer = new dom.window.Event('message');
    offer.data = { distrojs: PREVIEW_PORT, protocol: PREVIEW_PROTOCOL_VERSION };
    offer.ports = [channel.port2];
    dom.window.dispatchEvent(offer);
    await settle();
  };

  const lastOf = (type) => [...events].reverse().find((event) => event.t === type);

  beforeEach(async () => {
    dom = new JSDOM(PAGE, { url: 'http://preview.test/', pretendToBeVisual: true });
    greetings = [];
    events = [];
    // an embedder to talk to — a preview opened directly has none, and the agent stays silent
    Object.defineProperty(dom.window, 'parent', {
      configurable: true,
      value: { postMessage: (data) => greetings.push(data) },
    });
    // No layout in jsdom: a node's box is whatever its data-rect says, and a node without one
    // measures empty exactly like a module that renders nothing. jsdom's Range has no
    // getBoundingClientRect at all — the stub answers for the node the range was pointed at,
    // which is what a browser's union of the contents amounts to here.
    const rectOf = (element) => {
      const [x, y, width, height] = (element?.getAttribute?.('data-rect') ?? '0,0,0,0').split(',').map(Number);
      return { x, y, width, height, top: y, left: x, right: x + width, bottom: y + height };
    };
    dom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
      return rectOf(this);
    };
    dom.window.Range.prototype.getBoundingClientRect = function getBoundingClientRect() {
      return rectOf(this.commonAncestorContainer);
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Element = dom.window.Element;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
    globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);

    agent = new PreviewAgent();
    agent.start();
    await settle();
  });

  afterEach(() => {
    agent?.stop();
    editorPort?.close();
    dom.window.close();
    for (const key of ['window', 'document', 'Element', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) {
      delete globalThis[key];
    }
  });

  it('greets the embedder and says nothing else until a channel comes back', async () => {
    expect(greetings[0], 'the greeting announces a distrojs preview and its protocol')
      .toEqual({ distrojs: PREVIEW_HELLO, protocol: PREVIEW_PROTOCOL_VERSION });
    // before the channel exists there is nowhere to report to — and no listeners are attached
    const beforeLink = dom.window.document.getElementById('link');
    const ignored = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    beforeLink.dispatchEvent(ignored);
    expect(ignored.defaultPrevented, 'an unconnected agent leaves the application alone').toBe(false);
  });

  it('reports the geometry of every node that renders something', async () => {
    await connect();
    const geometry = lastOf('geometry');
    expect(geometry, 'geometry arrives as soon as the channel opens').toBeTruthy();
    expect(geometry.boxes).toEqual([{
      id: 'node-1',
      reference: '_ns_shop_t_component_n_card_v_0_0_1',
      depth: 0,
      x: 10, y: 20, width: 300, height: 120,
    }]);
    // node-2 paints nothing: no box to outline, so the editor is not told about it at all
    expect(geometry.boxes.some((box) => box.id === 'node-2')).toBe(false);
  });

  it('re-measures on demand', async () => {
    await connect();
    const before = events.filter((event) => event.t === 'geometry').length;
    editorPort.postMessage({ t: 'measure' });
    await settle();
    expect(events.filter((event) => event.t === 'geometry').length).toBe(before + 1);
  });

  it('hit-tests hover to the owning node, once per node', async () => {
    await connect();
    const inside = dom.window.document.getElementById('inside');
    const link = dom.window.document.getElementById('link');
    inside.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true }));
    await settle();
    expect(lastOf('hover').nodeId, 'a nested element resolves to the node that owns it').toBe('node-1');
    // moving deeper inside the SAME node is not news
    const before = events.filter((event) => event.t === 'hover').length;
    link.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true }));
    await settle();
    expect(events.filter((event) => event.t === 'hover').length).toBe(before);
  });

  it('turns a click into a pick and keeps it away from the application', async () => {
    await connect();
    const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    dom.window.document.getElementById('link').dispatchEvent(click);
    await settle();
    expect(click.defaultPrevented, 'the link does not navigate — inside the editor a click selects').toBe(true);
    expect(lastOf('pick').nodeId).toBe('node-1');
  });

  it('disarming hands the preview back to the application', async () => {
    await connect();
    editorPort.postMessage({ t: 'armed', armed: false });
    await settle();
    const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    dom.window.document.getElementById('link').dispatchEvent(click);
    await settle();
    expect(click.defaultPrevented, 'a disarmed preview behaves like the live page').toBe(false);
    expect(lastOf('pick'), 'and reports no picks').toBeUndefined();
  });

  it('stops cleanly: the document is left as it was found', async () => {
    await connect();
    agent.stop();
    const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    dom.window.document.getElementById('link').dispatchEvent(click);
    await settle();
    expect(click.defaultPrevented, 'no listener survives the agent').toBe(false);
  });
});
