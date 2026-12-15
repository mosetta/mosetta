// The editor↔preview conversation, driven in jsdom: the agent's greeting, the channel the editor
// hands back, and everything that flows over it afterwards — geometry, hover, picks, and the
// arming switch that decides whether a click selects a block or reaches the application.
//
// jsdom has no layout engine, so the numbers here come from a stubbed getBoundingClientRect: what
// is pinned is the PLUMBING (who is measured, what is filtered out, what reaches the editor), not
// the geometry itself — that one only a real browser can answer.
import { MessageChannel } from 'node:worker_threads';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { previewSlots, tileScopeClass } from '@mosetta/react/internal';
import { PreviewAgent, PreviewDomInspector } from '../../../node_modules/@mosetta/editor/tiles/previewBridge/previewAgent';
import { PREVIEW_HELLO, PREVIEW_PORT, PREVIEW_PROTOCOL_VERSION } from '../../../node_modules/@mosetta/editor/tiles/previewBridge/previewBridgeCommon';

const CARD_REF = 'shop@0.0.1/card/component';
const EMPTY_REF = 'shop@0.0.1/empty/component';
const STACK_REF = 'shop@0.0.1/stack/component';
const BTN_REF = 'shop@0.0.1/button/component';
const OUTLET_REF = '@mosetta/ui-kit-react@0.0.9/outlet/component';
const TEXT_REF = 'shop@0.0.1/text/component';

const PAGE = `<!doctype html><html><body>
  <div data-mosetta-node="node-1" data-mosetta-ref="${CARD_REF}" class="${tileScopeClass(CARD_REF)}" data-rect="10,20,300,120">
    <section id="inside" data-rect="10,20,300,80"><a id="link" href="/elsewhere">go</a>
      <span data-mosetta-slot="node-1:default" data-rect="12,95,0,0"></span>
    </section>
  </div>
  <div data-mosetta-node="node-2" data-mosetta-ref="${EMPTY_REF}" class="${tileScopeClass(EMPTY_REF)}">
    <span id="invisible"></span>
  </div>
</body></html>`;

describe('preview bridge protocol (agent side, jsdom)', () => {
  let dom = null;
  let agent = null;
  let greetings = [];
  let events = [];
  let editorPort = null;
  let unregisterSlot = null;
  /** trees handed to the realm — in the real preview this is the page manager's setCurrentPage */
  let applied = [];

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
    offer.data = { mosetta: PREVIEW_PORT, protocol: PREVIEW_PROTOCOL_VERSION };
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

    applied = [];
    agent = new PreviewAgent({ applyPage: (page) => applied.push(page) });
    agent.start();
    await settle();
  });

  afterEach(() => {
    agent?.stop();
    editorPort?.close();
    unregisterSlot?.();
    unregisterSlot = null;
    dom.window.close();
    for (const key of ['window', 'document', 'Element', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) {
      delete globalThis[key];
    }
  });

  it('greets the embedder and says nothing else until a channel comes back', async () => {
    expect(greetings[0], 'the greeting announces a mosetta preview and its protocol')
      .toEqual({ mosetta: PREVIEW_HELLO, protocol: PREVIEW_PROTOCOL_VERSION });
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
      reference: CARD_REF,
      depth: 0,
      x: 10, y: 20, width: 300, height: 120,
    }]);
    // node-2 paints nothing: no box to outline, so the editor is not told about it at all
    expect(geometry.boxes.some((box) => box.id === 'node-2')).toBe(false);
  });

  it('arms slot discovery only once the channel is open — hydration must not see markers', async () => {
    // arming is one-way and the registry is a realm singleton, so the invariant is pinned on the
    // CALL rather than on the flag (another test in this file may have armed it already)
    const arm = vi.spyOn(previewSlots, 'arm');
    await settle();
    expect(arm, 'a greeting alone changes nothing').not.toHaveBeenCalled();
    await connect();
    expect(arm, 'the app is mounted by the time the channel exists').toHaveBeenCalled();
    arm.mockRestore();
  });

  it('reports a rendered slot with its capacity and where the next child would land', async () => {
    await connect();
    // what a module's useChildren does under an armed preview: plant a marker, register the place
    unregisterSlot = previewSlots.register({ ownerId: 'node-1', slot: 'default', max: 'many', min: 0, filled: 1 });
    await settle();
    const slots = lastOf('geometry').slots;
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({ ownerId: 'node-1', slot: 'default', max: 'many', filled: 1, x: 12, y: 95 });
    expect(slots[0].area, 'what encloses the marker — the region to highlight for an empty slot')
      .toMatchObject({ x: 10, y: 20, width: 300, height: 80 });
  });

  it('a slot whose marker left the document is no longer offered', async () => {
    await connect();
    unregisterSlot = previewSlots.register({ ownerId: 'ghost', slot: 'side', max: 1, min: 0, filled: 0 });
    await settle();
    expect(lastOf('geometry').slots, 'an insertion point nobody can see is worse than none').toEqual([]);
  });

  it('a page scroll is a position, not new geometry — the overlay slides instead of re-measuring', async () => {
    await connect();
    const measurements = () => events.filter((event) => event.t === 'geometry').length;
    const before = measurements();
    dom.window.scrollX = 0;
    dom.window.scrollY = 240;
    dom.window.document.dispatchEvent(new dom.window.Event('scroll'));
    await settle();
    expect(lastOf('scroll'), 'the new position goes out at once').toMatchObject({ x: 0, y: 240 });
    expect(measurements(), 'and nothing was measured for it').toBe(before);
    // …but once the page settles, one honest measurement follows: anything fixed or sticky did
    // not move with the rest
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(measurements()).toBeGreaterThan(before);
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

  it('a prefab\'s own block reads as its prefab node — and as itself beside it, framed on its own', async () => {
    await connect();
    // an expanded prefab: its blocks under `<prefabNode>/<block>`, the page's own block in its outlet
    dom.window.document.body.insertAdjacentHTML('beforeend', `
      <div data-mosetta-node="frame/header" data-mosetta-ref="${STACK_REF}" class="${tileScopeClass(STACK_REF)}" data-rect="0,200,400,40">
        <a id="brand" href="/" data-mosetta-node="frame/brand" data-mosetta-ref="${BTN_REF}" class="${tileScopeClass(BTN_REF)}" data-rect="0,200,100,40">Brand</a>
      </div>
      <div data-mosetta-node="frame/outlet" data-mosetta-ref="${OUTLET_REF}" class="${tileScopeClass(OUTLET_REF)}" data-rect="0,240,400,100">
        <span id="gap" data-rect="0,320,400,20"></span>
        <p id="own" data-mosetta-node="post-title" data-mosetta-ref="${TEXT_REF}" class="${tileScopeClass(TEXT_REF)}" data-rect="0,240,400,20">Title</p>
      </div>`);
    await settle();
    const geometry = lastOf('geometry');
    expect(geometry.boxes.map((box) => box.id), 'the page sees the prefab as one block').toContain('frame');
    expect(geometry.parts.map((box) => box.id).sort(), 'its blocks come on their own — the outlet is the page\'s place')
      .toEqual(['frame/brand', 'frame/header']);

    const click = (id) => dom.window.document.getElementById(id).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    click('brand');
    await settle();
    expect(lastOf('pick')).toMatchObject({ nodeId: 'frame', part: 'frame/brand' });
    click('own');
    await settle();
    expect(lastOf('pick'), 'the page\'s own block in the outlet is no part').toMatchObject({ nodeId: 'post-title', part: null });
    click('gap');
    await settle();
    expect(lastOf('pick'), 'the outlet itself is not a block: the prefab around it is').toMatchObject({ nodeId: 'frame', part: null });
    dom.window.document.getElementById('brand').dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true }));
    await settle();
    expect(lastOf('hover')).toMatchObject({ nodeId: 'frame', part: 'frame/brand' });
  });

  it('a click on nothing at all is reported as nothing selected', async () => {
    await connect();
    const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    dom.window.document.body.dispatchEvent(click);
    await settle();
    expect(lastOf('pick'), 'the page background is how one steps out of a selection')
      .toMatchObject({ nodeId: null });
  });

  it('a new tree is handed to the realm instead of reloading it', async () => {
    await connect();
    const page = { id: 'home', reference: 'root', pattern: '/', children: [{ id: 'a', reference: 'x', children: [] }] };
    editorPort.postMessage({ t: 'page', page });
    await settle();
    expect(applied, 'the tree goes where the application reads it from').toHaveLength(1);
    expect(applied[0].children.map((child) => child.id)).toEqual(['a']);
  });

  it('the agent survives the trees it is handed — the editor does not know it exists', () => {
    // the node was attached on the way out, by the render runtime, so no editor document mentions
    // it: an incoming tree taken literally would unmount the very module that received it
    const current = {
      id: 'home',
      reference: 'root',
      pattern: '/',
      ssrRendered: true, // stamped by the shell; lives in the envelope, never in the document
      children: [
        { id: 'card', reference: 'card-v1', children: [] },
        { id: '__mosettaEditorBridge', reference: 'agent-v1', children: [] },
      ],
    };
    const next = { id: 'home', reference: 'root', pattern: '/', children: [{ id: 'card', reference: 'card-v1', children: [] }] };
    const merged = PreviewDomInspector.withAgentNode(current, next, 'agent-v1');
    expect(merged.children.map((child) => child.id), 'the agent rides on, last as always')
      .toEqual(['card', '__mosettaEditorBridge']);
    expect(merged.ssrRendered, 'and what the boot envelope added on top of the document stays').toBe(true);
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
