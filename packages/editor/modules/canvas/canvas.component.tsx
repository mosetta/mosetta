// Smart widget: the PREVIEW — an IFRAME onto the page's real path + ?previewToken, and the
// SELECTION OVERLAY drawn on top of it.
// Full realm isolation by design (the user's constructor experience: shared modules + shared
// memory inevitably collide): the iframe runs the REAL bootstrap with its own System/react/DI/
// caches, and the same URL is shareable with other observers. Refresh = key bump on savedCount
// (autosave in treeView keeps the draft on disk close to the session).
//
// The overlay lives HERE, in the editor's own document — never inside the previewed application,
// whose UI and stacking context it would otherwise have to fight. It is a pointer-transparent
// layer: hovering and clicking happen in the iframe, where the agent hit-tests the real DOM and
// reports back over a MessageChannel. Boxes arrive in the iframe's viewport coordinates, which is
// exactly this layer's coordinate space.
import { defineComponentModule } from '@distrojs/react';
import { windowEvents } from '@distrojs/runtime/dom';
import { useComponent, useIsPreviewMode, useSettings } from '@distrojs/react/hooks';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { findNodeDoc } from '@distrojs/content';
import './canvas.css';
import { useEditingSession } from '../content/useEditingSession';
import {
  INodeBox,
  isPreviewHello,
  ISlotBox,
  PREVIEW_PORT,
  PREVIEW_PROTOCOL_VERSION,
  previewBridgeIdOf,
  TPreviewCommand,
  TPreviewEvent,
} from '../previewBridge/previewBridgeCommon';

const shortName = (reference: string) => /_n_(.+?)_v_/.exec(reference)?.[1] ?? reference;

// The dock's "bring this panel forward" event. Spelled out rather than imported: the dock is a
// block of another system (@distrojs/ui-kit-react) and the editor does not depend on it — the two
// meet at a window event, which is the whole point of the dock exposing one.
const DOCK_FOCUS_EVENT = 'distrojs-ui:dock-focus';
const DEFAULT_PALETTE_SLOT = 'palette';

interface ICanvasSettings {
  /**
   * Dock panel that holds the palette — pressing "+" brings it forward. Optional with a default:
   * settings are copied into a node when it is INSERTED and never merged at runtime, so a page
   * composed before this setting existed carries no value for it.
   */
  readonly paletteSlot?: string;
}

interface IPreviewLink {
  readonly boxes: readonly INodeBox[];
  readonly slots: readonly ISlotBox[];
  readonly hoveredId: string | null;
  readonly connected: boolean;
  readonly command: (command: TPreviewCommand) => void;
}

/** a slot with room takes another block; a full one offers nothing */
const hasRoom = (slot: ISlotBox): boolean => slot.max === 'many' || slot.filled < slot.max;

/**
 * The editor's end of the preview conversation: waits for the agent's greeting, hands it one end
 * of a fresh MessageChannel, and keeps the geometry it reports. Re-runs whenever the iframe is
 * replaced (a new src/key means a new realm and a new agent).
 */
function usePreviewLink(frameKey: string, onPick: (nodeId: string | null) => void): IPreviewLink {
  const [boxes, setBoxes] = useState<readonly INodeBox[]>([]);
  const [slots, setSlots] = useState<readonly ISlotBox[]>([]);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const portRef = useRef<MessagePort | null>(null);
  // the pick handler changes with the session; the port must not be reopened for that
  const pickRef = useRef(onPick);
  pickRef.current = onPick;

  useEffect(() => {
    setBoxes([]);
    setSlots([]);
    setHoveredId(null);
    setConnected(false);

    const onEvent = (event: TPreviewEvent): void => {
      if (event.t === 'geometry') {
        setBoxes(event.boxes);
        setSlots(event.slots);
      } else if (event.t === 'hover') setHoveredId(event.nodeId);
      else pickRef.current(event.nodeId);
    };
    const onGreeting = (event: MessageEvent): void => {
      if (portRef.current || !isPreviewHello(event.data) || !event.source) return;
      const channel = new MessageChannel();
      channel.port1.onmessage = (message: MessageEvent) => onEvent(message.data as TPreviewEvent);
      channel.port1.start();
      portRef.current = channel.port1;
      // the greeting's own origin is the honest target; a sandboxed realm reports "null", which
      // is not a usable targetOrigin — those get the wildcard, and the port keeps the
      // conversation private either way
      const targetOrigin = event.origin && event.origin !== 'null' ? event.origin : '*';
      (event.source as Window).postMessage(
        { distrojs: PREVIEW_PORT, protocol: PREVIEW_PROTOCOL_VERSION },
        { targetOrigin, transfer: [channel.port2] },
      );
      setConnected(true);
    };

    window.addEventListener('message', onGreeting);
    return () => {
      window.removeEventListener('message', onGreeting);
      portRef.current?.close();
      portRef.current = null;
    };
  }, [frameKey]);

  const command = useCallback((message: TPreviewCommand) => portRef.current?.postMessage(message), []);
  return { boxes, slots, hoveredId, connected, command };
}

function Outline({ box, kind, label }: { box: INodeBox; kind: 'hover' | 'selected'; label?: string }) {
  return (
    <div className={`canvas-view__outline canvas-view__outline--${kind}`}
         data-outline={kind}
         data-outline-node={box.id}
         style={{ transform: `translate(${box.x}px, ${box.y}px)`, width: `${box.width}px`, height: `${box.height}px` }}>
      {label ? <span className="canvas-view__tag">{label}</span> : null}
    </div>
  );
}

/** a container with no width or height encloses nothing worth outlining — the "+" speaks for itself */
const drawableArea = (slot: ISlotBox) => (slot.area && slot.area.width > 0 && slot.area.height > 0 ? slot.area : null);

/**
 * The container a slot fills, outlined. Drawn for EVERY slot of the selected block — including the
 * ones that already hold children: "where can something go inside this block" is exactly what a
 * selected block should answer, and a slot with children is still a place. Other blocks' slots stay
 * unoutlined, or the page would be a grid of dashed rectangles.
 */
function SlotArea({ slot, area }: { slot: ISlotBox; area: NonNullable<ISlotBox['area']> }) {
  return (
    <div className="canvas-view__slot-area"
         data-slot-area={`${slot.ownerId}:${slot.slot}`}
         style={{
           transform: `translate(${area.x}px, ${area.y}px)`,
           width: `${area.width}px`,
           height: `${area.height}px`,
         }} />
  );
}

/**
 * An insertion point the preview is currently offering. The button alone says WHERE a block would
 * go, not WHAT it would go into — so hovering it names the place, the same way a selected block
 * names itself.
 */
function InsertionPoint({ slot, owner, active, onPick }: {
  slot: ISlotBox;
  owner: string;
  active: boolean;
  onPick: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const title = slot.slot === 'default' ? `add into ${owner}` : `add into ${owner} · #${slot.slot}`;
  // the tag sits above the outlined container when there is one, otherwise above the button itself
  const tag = drawableArea(slot) ?? { x: slot.x, y: slot.y };
  return (
    <>
      {hovered ? (
        <span className="canvas-view__tag canvas-view__tag--floating"
              data-slot-tag={`${slot.ownerId}:${slot.slot}`}
              style={{ transform: `translate(${tag.x}px, ${tag.y}px)` }}>{title}</span>
      ) : null}
      <button type="button"
              className={`canvas-view__plus${active ? ' canvas-view__plus--active' : ''}`}
              data-slot-plus={`${slot.ownerId}:${slot.slot}`}
              data-slot-active={active || undefined}
              aria-label={title}
              style={{ transform: `translate(${slot.x}px, ${slot.y}px)` }}
              onPointerEnter={() => setHovered(true)}
              onPointerLeave={() => setHovered(false)}
              onClick={onPick}>+</button>
    </>
  );
}

export default defineComponentModule<ICanvasSettings>({
  Component: () => {
    const { session, state } = useEditingSession();
    const { paletteSlot = DEFAULT_PALETTE_SLOT } = useSettings<ICanvasSettings>();
    const preview = useIsPreviewMode();
    // a pick already IS the selection — revealing it would yank the page under the pointer
    const pickedRef = useRef<string | null>(null);
    const onPick = useCallback((nodeId: string | null) => {
      const doc = session.snapshot().doc;
      if (!doc) return;
      // a click that landed on no block at all means "never mind" — the page background is how one
      // steps back out of a selection
      if (!nodeId) {
        pickedRef.current = null;
        session.selectNode(null);
        return;
      }
      // ids the draft no longer knows (an edit landed after the frame rendered) are dropped
      if (!findNodeDoc(doc, nodeId)) return;
      pickedRef.current = nodeId;
      session.selectNode(nodeId);
    }, [session]);

    const pattern = (state.doc as { pattern?: string } | null)?.pattern ?? '/';
    // previewToken: the token carries the revision identity; the PATH stays the page's real
    // pattern so modules inside the preview see an honest location. editorBridge NAMES the agent
    // to attach — derived from this module's own reference, so the preview gets the agent of THIS
    // editor build. The URL shared with observers is the same address without that parameter.
    const bridgeId = previewBridgeIdOf(useComponent().reference);
    const src = `${pattern}?previewToken=${state.pageName}.${state.rev}&editorBridge=${bridgeId}`;
    const frameKey = `${src}#${state.savedCount}`;
    const { boxes, slots, hoveredId, connected, command } = usePreviewLink(frameKey, onPick);

    const selectedId = state.selectedNodeId;
    useEffect(() => {
      if (!connected || !selectedId) return;
      if (pickedRef.current === selectedId) return; // selected from inside — already in view
      command({ t: 'reveal', nodeId: selectedId });
    }, [connected, selectedId, command]);

    const byId = useMemo(() => new Map(boxes.map((box) => [box.id, box])), [boxes]);
    const selectedBox = selectedId ? byId.get(selectedId) : undefined;
    const hoveredBox = hoveredId && hoveredId !== selectedId ? byId.get(hoveredId) : undefined;
    const point = state.insertionPoint;
    // pressing "+" only NAMES the place; the palette puts a block there. Pressing the chosen one
    // again takes the choice back.
    const pickSlot = (slot: ISlotBox) => {
      const chosen = point?.parentId === slot.ownerId && point.slot === slot.slot;
      session.setInsertionPoint(chosen ? null : { parentId: slot.ownerId, slot: slot.slot, index: slot.filled });
      // …and the palette is where the block comes from, so it had better be on screen. The dock
      // is a generic block: it is asked by a window event, and knows nothing of the editor.
      if (!chosen) windowEvents.emit(DOCK_FOCUS_EVENT, { slot: paletteSlot });
    };
    const ownerOf = (slot: ISlotBox) => {
      const box = byId.get(slot.ownerId);
      return box ? shortName(box.reference) : slot.ownerId;
    };
    // every place the SELECTED block offers, filled ones included: "what can go inside this block"
    // is the question a selection asks, and a slot with children is still a place
    const selectedSlots = useMemo(() => slots
      .filter((slot) => slot.ownerId === selectedId)
      .map((slot) => ({ slot, area: drawableArea(slot) }))
      .filter((entry): entry is { slot: ISlotBox; area: NonNullable<ISlotBox['area']> } => entry.area !== null),
    [slots, selectedId]);

    // inside a preview realm the canvas must NOT spawn another preview (iframe-in-iframe forever
    // when the workbench page previews itself)
    if (preview) {
      return <div className="canvas-view canvas-view__empty"
                  data-canvas-preview-stub>A preview inside a preview does not expand</div>;
    }
    if (!state.doc) {
      return <div className="canvas-view canvas-view__empty"
                  data-canvas-empty>The preview of the opened page will appear here</div>;
    }

    return (
      // dock-panel-flush: opt-in to the dock's full-bleed panel contract (no padding around the iframe)
      <div className="canvas-view dock-panel-flush"
           data-canvas={state.pageName ?? undefined}>
        <div className="canvas-view__stage">
          <iframe key={frameKey}
                  className="canvas-view__frame"
                  title={`preview: ${state.pageName} r${state.rev}`}
                  data-preview-src={src}
                  data-saved-count={state.savedCount}
                  src={src} />
          <div className="canvas-view__overlay"
               data-overlay-connected={connected || undefined}
               data-overlay-boxes={boxes.length}
               data-overlay-slots={slots.length}>
            {/* the selected block's places first, so its own outline stays on top of them */}
            {selectedSlots.map(({ slot, area }) => (
              <SlotArea key={`area:${slot.ownerId}:${slot.slot}`}
                        slot={slot}
                        area={area} />
            ))}
            {hoveredBox ? <Outline box={hoveredBox}
                                   kind="hover" /> : null}
            {selectedBox ? <Outline box={selectedBox}
                                    kind="selected"
                                    label={shortName(selectedBox.reference)} /> : null}
            {slots.filter(hasRoom).map((slot) => (
              <InsertionPoint key={`${slot.ownerId}:${slot.slot}`}
                              slot={slot}
                              owner={ownerOf(slot)}
                              active={point?.parentId === slot.ownerId && point.slot === slot.slot}
                              onPick={() => pickSlot(slot)} />
            ))}
          </div>
        </div>
      </div>
    );
  },
  defaultSettings() {
    return { paletteSlot: DEFAULT_PALETTE_SLOT };
  },
});
