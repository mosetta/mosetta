// The editor's AGENT inside the preview realm. Draws nothing (the overlay lives in the editor's
// own document, where it cannot collide with the application's UI) — it measures, hit-tests, and
// reports over the channel described in previewBridgeCommon.
import { previewSlots } from '@mosetta/react';
import type { IBlueprint } from '@mosetta/core';
import {
  ILandingPlace,
  isPreviewPortOffer,
  PREVIEW_HELLO,
  PREVIEW_PROTOCOL_VERSION,
  TPreviewCommand,
  TPreviewEvent,
} from './previewBridgeCommon';
import { PreviewDomInspector, withAgentNode } from './previewAgentDom';

export { PreviewDomInspector, withAgentNode };

// The greeting repeats until the embedder answers: the agent may mount before the editor listens.
const HELLO_INTERVAL_MS = 300;
const HELLO_ATTEMPTS = 20;

// Events swallowed while armed; pointer and touch events stay untouched so native scroll/hover work.
const SUPPRESSED_EVENTS = ['click', 'auxclick', 'dblclick', 'mousedown', 'mouseup', 'submit'] as const;

/** How long after the last scroll event the page is considered settled and re-measured. */
const SCROLL_SETTLE_MS = 150;

export interface IPreviewAgentOptions {
  /** What a live tree update does in this realm — in practice the page manager's setCurrentPage. */
  readonly applyPage?: (page: IBlueprint) => void;
  /** Where a block is about to go, or nowhere — the landing space follows (withLanding). */
  readonly applyLanding?: (at: ILandingPlace | null) => void;
  /** What new provider views do in this realm — in practice the application's views store. */
  readonly applyViews?: (views: Readonly<Record<string, unknown>>) => void;
  /** Target preview window when mounted from an embedded client preview host (defaults to window). */
  readonly win?: Window;
  /** Direct MessagePort handed over by an embedded preview host, skipping the postMessage handshake. */
  readonly port?: MessagePort;
}

/** Runs inside the preview realm to connect rendered layout and pointer events to the editor canvas. */
export class PreviewAgent {
  private readonly win: Window;

  private readonly doc: Document;

  private readonly inspector: PreviewDomInspector;

  private port: MessagePort | null = null;

  private armed = true;

  private helloTimer: ReturnType<typeof setInterval> | null = null;

  private frame: number | null = null;

  private hovered: string | null = null;

  private hoveredPart: string | null = null;

  private hoveredCtrl = false;

  private pointer: { x: number; y: number } | null = null;

  private pointerFrame: number | null = null;

  private resizeObserver: ResizeObserver | null = null;

  private readonly watched = new Set<Element>();

  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly mutationObserver: MutationObserver;

  private unwatchSlots: (() => void) | null = null;

  constructor(private readonly options: IPreviewAgentOptions = {}) {
    this.win = options.win ?? window;
    this.doc = this.win.document;
    this.inspector = new PreviewDomInspector(this.win, this.doc);
    const ObserverCtor = (this.win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver ?? MutationObserver;
    this.mutationObserver = new ObserverCtor(() => this.schedule());
  }

  start(): void {
    if (this.options.port) {
      this.bindPort(this.options.port);
      return;
    }
    if (this.win.parent === this.win) return;
    this.win.addEventListener('message', this.onWindowMessage);
    let attempts = 0;
    const greet = (): void => {
      if (this.port || attempts++ >= HELLO_ATTEMPTS) return this.stopGreeting();
      this.win.parent.postMessage({ mosetta: PREVIEW_HELLO, protocol: PREVIEW_PROTOCOL_VERSION }, '*');
    };
    greet();
    this.helloTimer = setInterval(greet, HELLO_INTERVAL_MS);
  }

  stop(): void {
    this.stopGreeting();
    this.win.removeEventListener('message', this.onWindowMessage);
    this.unwatchSlots?.();
    this.unwatchSlots = null;
    this.detachDocument();
    if (this.frame !== null) this.win.cancelAnimationFrame(this.frame);
    if (this.pointerFrame !== null) this.win.cancelAnimationFrame(this.pointerFrame);
    this.port?.close();
    this.port = null;
  }

  private stopGreeting(): void {
    if (this.helloTimer !== null) clearInterval(this.helloTimer);
    this.helloTimer = null;
  }

  private bindPort(port: MessagePort): void {
    this.port = port;
    this.stopGreeting();
    port.onmessage = (message: MessageEvent) => this.onCommand(message.data as TPreviewCommand);
    port.start();
    this.attachDocument();
    this.unwatchSlots = previewSlots.subscribe(this.schedule);
    previewSlots.arm();
    this.schedule();
  }

  private readonly onWindowMessage = (event: MessageEvent): void => {
    if (this.port || !isPreviewPortOffer(event.data)) return;
    const port = event.ports[0];
    if (!port) return;
    this.bindPort(port);
  };

  private onCommand(command: TPreviewCommand): void {
    switch (command.t) {
      case 'armed':
        this.armed = command.armed;
        return;
      case 'measure':
        this.schedule();
        return;
      case 'views':
        this.options.applyViews?.(command.views);
        this.schedule();
        return;
      case 'page':
        this.options.applyPage?.(command.page);
        this.schedule();
        return;
      case 'landing':
        this.options.applyLanding?.(command.at);
        this.schedule();
        return;
      case 'reveal':
        this.inspector.revealNode(command.nodeId);
        return;
    }
  }

  private attachDocument(): void {
    for (const type of SUPPRESSED_EVENTS) {
      this.doc.addEventListener(type, this.onSuppressed, true);
    }
    this.doc.addEventListener('pointermove', this.onPointerMove, { capture: true, passive: true });
    this.doc.documentElement.addEventListener('pointerleave', this.onPointerLeave, { passive: true });
    this.win.addEventListener('resize', this.schedule, { passive: true });
    this.win.addEventListener('load', this.schedule, { passive: true });
    this.doc.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    const ResizeCtor = (this.win as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver
      ?? (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
    if (ResizeCtor) {
      this.resizeObserver = new ResizeCtor(() => this.schedule());
      this.resizeObserver.observe(this.doc.documentElement);
    }
    this.mutationObserver.observe(this.doc.documentElement, {
      subtree: true, childList: true, attributes: true, characterData: true,
    });
  }

  private detachDocument(): void {
    for (const type of SUPPRESSED_EVENTS) {
      this.doc.removeEventListener(type, this.onSuppressed, true);
    }
    this.doc.removeEventListener('pointermove', this.onPointerMove, true);
    this.doc.documentElement.removeEventListener('pointerleave', this.onPointerLeave);
    this.win.removeEventListener('resize', this.schedule);
    this.win.removeEventListener('load', this.schedule);
    this.doc.removeEventListener('scroll', this.onScroll, true);
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.watched.clear();
    this.mutationObserver.disconnect();
  }

  private readonly onSuppressed = (event: Event): void => {
    if (!this.armed) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === 'click') {
      const { ctrlKey, metaKey } = event as MouseEvent;
      this.send({
        t: 'pick',
        nodeId: this.inspector.nodeIdOf(event.target),
        part: this.inspector.partOf(event.target),
        ctrl: ctrlKey || metaKey,
      });
    }
  };

  private readonly onPointerMove = (event: Event): void => {
    if (!this.armed) return;
    const { clientX, clientY, ctrlKey, metaKey } = event as PointerEvent;
    this.pointer = { x: clientX, y: clientY };
    this.pointerFrame ??= this.win.requestAnimationFrame(() => {
      this.pointerFrame = null;
      if (this.pointer) this.send({ t: 'pointer', ...this.pointer, scroll: { x: this.win.scrollX, y: this.win.scrollY } });
    });
    const nodeId = this.inspector.nodeIdOf(event.target);
    const part = this.inspector.partOf(event.target);
    const ctrl = ctrlKey || metaKey;
    if (nodeId === this.hovered && part === this.hoveredPart && ctrl === this.hoveredCtrl) return;
    this.hovered = nodeId;
    this.hoveredPart = part;
    this.hoveredCtrl = ctrl;
    this.send({ t: 'hover', nodeId, part, ctrl });
  };

  private readonly onPointerLeave = (): void => {
    if (this.hovered === null) return;
    this.hovered = null;
    this.hoveredPart = null;
    this.hoveredCtrl = false;
    this.send({ t: 'hover', nodeId: null });
  };

  private readonly onScroll = (event: Event): void => {
    const target = event.target;
    const isPage = target === this.doc || target === this.doc.scrollingElement || target === this.doc.documentElement;
    if (!isPage) {
      this.schedule();
      return;
    }
    this.send({ t: 'scroll', x: this.win.scrollX, y: this.win.scrollY });
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(this.schedule, SCROLL_SETTLE_MS);
  };

  private readonly schedule = (): void => {
    if (this.frame !== null) return;
    this.frame = this.win.requestAnimationFrame(() => {
      this.frame = null;
      this.measure();
    });
  };

  private measure(): void {
    if (!this.win.innerWidth || !this.win.innerHeight) return;
    const { boxes, units, parts, slots, slotContainers } = this.inspector.measure();
    this.watchSizes(slotContainers);
    this.send({
      t: 'geometry',
      boxes,
      units,
      parts,
      slots,
      viewport: { width: this.win.innerWidth, height: this.win.innerHeight },
      scroll: { x: this.win.scrollX, y: this.win.scrollY },
    });
  }

  private watchSizes(containers: ReadonlySet<Element>): void {
    if (!this.resizeObserver) return;
    for (const element of containers) {
      if (this.watched.has(element)) continue;
      this.watched.add(element);
      this.resizeObserver.observe(element);
    }
    for (const element of this.watched) {
      if (containers.has(element)) continue;
      this.resizeObserver.unobserve(element);
      this.watched.delete(element);
    }
  }

  private send(event: TPreviewEvent): void {
    this.port?.postMessage(event);
  }
}
