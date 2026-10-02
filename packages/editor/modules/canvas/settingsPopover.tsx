// The selected block's settings, over the canvas: beside the block where there is room
// (popoverPlacement.ts). A grip in the popover's free corner resizes it; the size the author
// settles on is their wish for every popover after (popoverSize.ts), fitted to the room each
// one gets. The same NodeSettings a settings panel would show — the canvas only decides where
// it goes and how big it may be.
//
// The wish is a LEAST size: a form with more in it grows taller, up to the room there is, and a
// form with a wide field (a paragraph's text, `data-wide-field`) widens the card for it — the
// popover tells the canvas what its content asks for (`onContent`), the canvas places it. The
// rest of the form keeps the wished width (canvas.css), so a wide text does not stretch a select.
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import type { EditingSession, IEditingState } from '@mosetta/content';
import { NodeSettings } from '../content/nodeSettings';
import type { IPopoverPlacement } from './popoverPlacement';
import { DEFAULT_POPOVER_SIZE, gripCornerOf, resizeBox, type IPopoverSize, type IResizedBox } from './popoverSize';

const nameOf = (reference: string) => /_n_(.+?)_v_/.exec(reference)?.[1] ?? reference;

interface IDrag {
  /** the placement at the grab: the edges opposite the grip stay where they were */
  readonly placement: IPopoverPlacement;
  readonly start: { readonly width: number; readonly height: number };
  readonly from: { readonly x: number; readonly y: number };
  /** client pixels per stage pixel (an emulated viewport scales the stage) */
  readonly scale: number;
  readonly box: IResizedBox;
}

/** what the form inside asks for: its height with room enough, and whether it holds a wide field */
export interface IPopoverContent {
  readonly height: number;
  readonly wide: boolean;
}

export function SettingsPopover({ session, state, hidden, placement, size, onResize, onContent, stage, reference }: {
  session: EditingSession;
  state: IEditingState;
  /** out of the way for a moment (the page scrolls, the block is out of sight) — kept, not closed */
  hidden: boolean;
  placement: IPopoverPlacement;
  /** the author's wished size; the placement already fitted its width */
  size: IPopoverSize;
  onResize(size: IPopoverSize): void;
  onContent(content: IPopoverContent): void;
  stage: { width: number; height: number };
  reference: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<IDrag | null>(null);
  const place = drag?.placement ?? placement;
  const corner = gripCornerOf(place);
  // the wished height is the least one; more content grows the card, up to the room there is
  const least = size.height !== null ? Math.min(size.height, placement.maxHeight) : undefined;
  const style: CSSProperties & Record<'--settings-wish-width', string> = {
    left: `${drag ? drag.box.x : placement.x}px`,
    width: `${drag ? drag.box.width : placement.width}px`,
    maxHeight: `${place.maxHeight}px`,
    ...(drag ? { height: `${drag.box.height}px` } : least !== undefined ? { minHeight: `${least}px` } : {}),
    top: `${place.y}px`,
    ...(place.fromBottom ? { transform: 'translateY(-100%)' } : {}),
    // the width the author wished for: what the form's ordinary controls keep (canvas.css)
    '--settings-wish-width': `${size.width}px`,
  };

  // what the content asks for, told whenever it changes: the height it would take with room (the
  // card's own chrome plus the whole scrolled body) and whether a wide field is in it
  useLayoutEffect(() => {
    const root = rootRef.current;
    const body = bodyRef.current;
    if (!root || !body) return undefined;
    let told: IPopoverContent | null = null;
    const tell = () => {
      const next = { height: root.offsetHeight - body.clientHeight + body.scrollHeight, wide: body.querySelector('[data-wide-field]') !== null };
      if (told && told.wide === next.wide && Math.abs(told.height - next.height) < 2) return;
      told = next;
      onContent(next);
    };
    tell();
    const view = root.ownerDocument.defaultView;
    const resize = view?.ResizeObserver ? new view.ResizeObserver(tell) : null;
    if (body.firstElementChild) resize?.observe(body.firstElementChild);
    const mutations = view?.MutationObserver ? new view.MutationObserver(tell) : null;
    mutations?.observe(body, { subtree: true, childList: true });
    return () => {
      resize?.disconnect();
      mutations?.disconnect();
    };
  }, [onContent]);

  const grab = (e: ReactPointerEvent<HTMLDivElement>) => {
    const root = rootRef.current;
    if (!root || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const rect = root.getBoundingClientRect();
    const scale = placement.width > 0 && rect.width > 0 ? rect.width / placement.width : 1;
    const start = { width: placement.width, height: rect.height / scale };
    setDrag({ placement, start, from: { x: e.clientX, y: e.clientY }, scale, box: { x: placement.x, ...start } });
  };
  const follow = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const delta = { dx: (e.clientX - drag.from.x) / drag.scale, dy: (e.clientY - drag.from.y) / drag.scale };
    setDrag({ ...drag, box: resizeBox(drag.placement, drag.start, delta, stage) });
  };
  const release = () => {
    if (!drag) return;
    onResize({ width: Math.round(drag.box.width), height: Math.round(drag.box.height) });
    setDrag(null);
  };

  return (
    <div ref={rootRef}
         className={`canvas-view__settings${drag ? ' canvas-view__settings--resizing' : ''}${corner.vertical === 'top' ? ' canvas-view__settings--grip-top' : ''}${hidden ? ' canvas-view__settings--hidden' : ''}`}
         style={style}
         data-test-id="canvas-settings"
         data-settings-hidden={hidden || undefined}
         data-settings-side={placement.side}
         // the canvas's own pointer and key handling is for the page, not for the form
         onMouseDown={(e) => e.stopPropagation()}>
      <div className="canvas-view__settings-head">
        <span className="canvas-view__settings-name">{nameOf(reference)}</span>
        <span className="canvas-view__settings-id">{state.selectedNodeId}</span>
        <button type="button"
                className="canvas-view__settings-action"
                data-test-id="canvas-settings-close"
                data-tooltip="Close the settings — the block is deselected"
                aria-label="Close settings"
                onClick={() => session.selectNode(null)}>
          ×
        </button>
      </div>
      <div ref={bodyRef}
           className="canvas-view__settings-body">
        <NodeSettings session={session}
                      state={state} />
      </div>
      <div className={`canvas-view__settings-grip canvas-view__settings-grip--${corner.vertical}-${corner.horizontal}`}
           data-test-id="canvas-settings-grip"
           data-tooltip="Drag to resize the settings — the size is remembered · double-click for the default"
           aria-hidden="true"
           onPointerDown={grab}
           onPointerMove={follow}
           onPointerUp={release}
           onPointerCancel={release}
           onDoubleClick={() => onResize(DEFAULT_POPOVER_SIZE)}>
        <svg viewBox="0 0 10 10">
          <path d="M9 3L3 9M9 6.5L6.5 9"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.2"
                strokeLinecap="round" />
        </svg>
      </div>
    </div>
  );
}
