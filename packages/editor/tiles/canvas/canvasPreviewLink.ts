// Editor side of the MessageChannel conversation with PreviewAgent inside the canvas iframe.
import { RefObject, useCallback, useEffect, useRef, useState } from 'react';
import type { IPageDoc } from '@mosetta/content';
import {
  INodeBox,
  IPreviewViewport,
  ISlotBox,
  PREVIEW_PORT,
  PREVIEW_PROTOCOL_VERSION,
  PreviewBridgeProtocol,
  TPreviewCommand,
  TPreviewEvent,
} from '../previewBridge/previewBridgeCommon';
import type { IPreviewFrameHost } from './previewFrameHost';
import { ScrollWatch } from './scrollWatch';
import { SCROLL_LULL_MS } from './canvasOverlayModel';
import type { TViewportPreset } from './canvasViewportPresets';
import { frameFits, useFrameSizeWatch, useStaleFailsafe } from './canvasFrameWatch';
import type { IFrameSize } from './canvasFrameWatch';

export interface IPreviewLink {
  readonly scrolling: boolean;
  readonly boxes: readonly INodeBox[];
  readonly slots: readonly ISlotBox[];
  readonly units: ReadonlySet<string> | null;
  readonly viewport: IPreviewViewport | null;
  /** the frame's own box, or null where nothing lays out (a test DOM) */
  readonly frameSize: IFrameSize | null;
  /** the boxes were measured for another viewport preset: not this frame, not to be drawn */
  readonly stale: boolean;
  readonly hoveredId: string | null;
  readonly hoveredPart: string | null;
  readonly parts: readonly INodeBox[];
  readonly hoveredCtrl: boolean;
  readonly connected: boolean;
  readonly command: (command: TPreviewCommand) => void;
  /** the sheet: the element the frame fills — every box is measured from its corner */
  readonly sheetRef: RefObject<HTMLDivElement | null>;
  readonly overlayRef: RefObject<HTMLDivElement | null>;
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
}

export interface IPreviewLinkOptions {
  readonly frameKey: string;
  readonly preset: TViewportPreset;
  readonly onPick: (nodeId: string | null, ctrl: boolean, part: string | null) => void;
  readonly onHover: (nodeId: string | null, part: string | null) => void;
  readonly onPointer: (x: number, y: number) => void;
  readonly previewHost?: IPreviewFrameHost | null;
  readonly initialDocRef?: RefObject<IPageDoc | null>;
}

function createOverlaySlider(
  overlayRef: RefObject<HTMLDivElement | null>,
  scrollBase: RefObject<{ x: number; y: number }>,
): { slide: (x: number, y: number) => boolean; reset: () => void } {
  let slid = { x: 0, y: 0 };
  return {
    reset: () => {
      slid = { x: NaN, y: NaN };
    },
    slide: (x: number, y: number): boolean => {
      const layer = overlayRef.current;
      if (!layer || (slid.x === x && slid.y === y)) return false;
      slid = { x, y };
      const { x: baseX, y: baseY } = scrollBase.current;
      layer.style.transform = x === baseX && y === baseY ? '' : `translate(${baseX - x}px, ${baseY - y}px)`;
      return true;
    },
  };
}

function startSameOriginScrollFollow(
  frameRef: RefObject<HTMLIFrameElement | null>,
  slide: (x: number, y: number) => boolean,
  scroll: ScrollWatch,
): () => void {
  let frameLoop = 0;
  const follow = (): void => {
    frameLoop = window.requestAnimationFrame(follow);
    const view = frameRef.current?.contentWindow;
    if (!view) return;
    try {
      if (slide(view.scrollX, view.scrollY)) scroll.moved();
    } catch {
      // fallback: cross-origin frame cannot be polled directly; MessageChannel scroll events take over
      window.cancelAnimationFrame(frameLoop);
      frameLoop = 0;
    }
  };
  frameLoop = window.requestAnimationFrame(follow);
  return () => {
    if (frameLoop) window.cancelAnimationFrame(frameLoop);
  };
}

interface IGeometryHandlers {
  readonly scrollBase: RefObject<{ x: number; y: number }>;
  readonly slider: { slide: (x: number, y: number) => boolean; reset: () => void };
  readonly scroll: ScrollWatch;
  readonly frameSize: RefObject<IFrameSize | null>;
  readonly preset: RefObject<TViewportPreset>;
  readonly setMeasured: (preset: TViewportPreset) => void;
  readonly setBoxes: (boxes: readonly INodeBox[]) => void;
  readonly setParts: (parts: readonly INodeBox[]) => void;
  readonly setSlots: (slots: readonly ISlotBox[]) => void;
  readonly setUnits: (units: ReadonlySet<string>) => void;
  readonly setViewport: (viewport: IPreviewViewport) => void;
  readonly setHovered: (hovered: { id: string | null; part: string | null; ctrl: boolean }) => void;
  readonly pickRef: RefObject<IPreviewLinkOptions['onPick']>;
  readonly hoverRef: RefObject<IPreviewLinkOptions['onHover']>;
  readonly pointerRef: RefObject<IPreviewLinkOptions['onPointer']>;
}

function dispatchPreviewEvent(event: TPreviewEvent, handlers: IGeometryHandlers): void {
  switch (event.t) {
    case 'geometry':
      handlers.scrollBase.current = event.scroll;
      handlers.slider.reset();
      handlers.slider.slide(event.scroll.x, event.scroll.y);
      handlers.setBoxes(event.boxes);
      handlers.setParts(event.parts ?? []);
      handlers.setSlots(event.slots);
      if (event.units) handlers.setUnits(new Set(event.units));
      handlers.setViewport(event.viewport);
      handlers.scroll.settled();
      // a measurement of the frame as it is NOW ends the wait; one of the frame before the
      // author switched the preset leaves the overlay hidden until the next
      if (frameFits(event.viewport, handlers.frameSize.current)) handlers.setMeasured(handlers.preset.current);
      return;
    case 'scroll':
      if (handlers.slider.slide(event.x, event.y)) handlers.scroll.moved();
      return;
    case 'hover':
      handlers.setHovered({ id: event.nodeId, part: event.part ?? null, ctrl: event.ctrl ?? false });
      handlers.hoverRef.current(event.nodeId, event.part ?? null);
      return;
    case 'pointer':
      handlers.pointerRef.current(
        event.x + event.scroll.x - handlers.scrollBase.current.x,
        event.y + event.scroll.y - handlers.scrollBase.current.y,
      );
      return;
    case 'pick':
      handlers.pickRef.current(event.nodeId, event.ctrl ?? false, event.part ?? null);
      return;
  }
}

export function usePreviewLink(options: IPreviewLinkOptions): IPreviewLink {
  const { frameKey, preset, onPick, onHover, onPointer, previewHost = null, initialDocRef } = options;
  const [boxes, setBoxes] = useState<readonly INodeBox[]>([]);
  const [parts, setParts] = useState<readonly INodeBox[]>([]);
  const [slots, setSlots] = useState<readonly ISlotBox[]>([]);
  const [units, setUnits] = useState<ReadonlySet<string> | null>(null);
  const [viewport, setViewport] = useState<IPreviewViewport | null>(null);
  const [frameSize, setFrameSize] = useState<IFrameSize | null>(null);
  const [measured, setMeasured] = useState<TViewportPreset>(preset);
  const [hovered, setHovered] = useState<{ id: string | null; part: string | null; ctrl: boolean }>({ id: null, part: null, ctrl: false });
  const [connected, setConnected] = useState(false);
  const [scrolling, setScrolling] = useState(false);

  const portRef = useRef<MessagePort | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const scrollBase = useRef({ x: 0, y: 0 });
  const frameSizeRef = useRef<IFrameSize | null>(null);
  const presetRef = useRef(preset);
  presetRef.current = preset;
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const hoverRef = useRef(onHover);
  hoverRef.current = onHover;
  const pointerRef = useRef(onPointer);
  pointerRef.current = onPointer;

  useEffect(() => {
    setBoxes([]);
    setParts([]);
    setSlots([]);
    setViewport(null);
    setHovered({ id: null, part: null, ctrl: false });
    setConnected(false);
    setScrolling(false);
    setMeasured(presetRef.current);

    const scroll = new ScrollWatch(setScrolling, SCROLL_LULL_MS);
    const slider = createOverlaySlider(overlayRef, scrollBase);
    const stopFollow = startSameOriginScrollFollow(frameRef, slider.slide, scroll);
    const handlers: IGeometryHandlers = {
      scrollBase, slider, scroll, frameSize: frameSizeRef, preset: presetRef, setMeasured,
      setBoxes, setParts, setSlots, setUnits, setViewport, setHovered, pickRef, hoverRef, pointerRef,
    };

    const attachPort = (port: MessagePort): void => {
      portRef.current?.close();
      port.onmessage = (message: MessageEvent) => dispatchPreviewEvent(message.data as TPreviewEvent, handlers);
      port.start();
      portRef.current = port;
      setConnected(true);
    };

    const onGreeting = (event: MessageEvent): void => {
      if (!PreviewBridgeProtocol.isHello(event.data) || !event.source) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      const channel = new MessageChannel();
      attachPort(channel.port1);
      const targetOrigin = event.origin && event.origin !== 'null' ? event.origin : '*';
      event.source.postMessage(
        { mosetta: PREVIEW_PORT, protocol: PREVIEW_PROTOCOL_VERSION },
        { targetOrigin, transfer: [channel.port2] },
      );
    };

    let unmountHost: (() => void) | null = null;
    if (previewHost && frameRef.current && initialDocRef?.current) {
      unmountHost = previewHost.mount(frameRef.current, initialDocRef.current, attachPort);
    } else {
      window.addEventListener('message', onGreeting);
    }

    return () => {
      unmountHost?.();
      window.removeEventListener('message', onGreeting);
      stopFollow();
      scroll.dispose();
      portRef.current?.close();
      portRef.current = null;
    };
  }, [frameKey, previewHost]);

  const command = useCallback((message: TPreviewCommand) => portRef.current?.postMessage(message), []);
  useFrameSizeWatch({ sheet: sheetRef, frameSize: frameSizeRef, setFrameSize, connected, command });
  const stale = measured !== preset;
  useStaleFailsafe({ stale, preset: presetRef, setMeasured });

  // the author switched the preset: the agent re-measures on its own resize — this one is certain
  useEffect(() => {
    command({ t: 'measure' });
  }, [preset, command]);

  return {
    scrolling, boxes, units, slots, viewport, frameSize, stale,
    hoveredId: hovered.id, hoveredPart: hovered.part, parts, hoveredCtrl: hovered.ctrl,
    connected, command, sheetRef, overlayRef, frameRef,
  };
}
