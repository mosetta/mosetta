// The selected block's settings, over the canvas: beside the block where there is room
// (popoverPlacement.ts). A grip in the popover's free corner resizes it; the size the author
// settles on is their wish for every popover after (popoverSize.ts), fitted to the room each
// one gets. The same NodeSettings a settings panel would show — the canvas only decides where
// it goes and how big it may be.
import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { EditingSession, IEditingState } from '@distrojs/content';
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

export function SettingsPopover({ session, state, placement, size, onResize, stage, reference }: {
  session: EditingSession;
  state: IEditingState;
  placement: IPopoverPlacement;
  /** the author's wished size; the placement already fitted its width */
  size: IPopoverSize;
  onResize(size: IPopoverSize): void;
  stage: { width: number; height: number };
  reference: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<IDrag | null>(null);
  const place = drag?.placement ?? placement;
  const corner = gripCornerOf(place);
  const height = drag ? drag.box.height : size.height !== null ? Math.min(size.height, placement.maxHeight) : undefined;
  const style = {
    left: `${drag ? drag.box.x : placement.x}px`,
    width: `${drag ? drag.box.width : placement.width}px`,
    maxHeight: `${place.maxHeight}px`,
    ...(height !== undefined ? { height: `${height}px` } : {}),
    top: `${place.y}px`,
    ...(place.fromBottom ? { transform: 'translateY(-100%)' } : {}),
  };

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
         className={`canvas-view__settings${drag ? ' canvas-view__settings--resizing' : ''}${corner.vertical === 'top' ? ' canvas-view__settings--grip-top' : ''}`}
         style={style}
         data-test-id="canvas-settings"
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
      <div className="canvas-view__settings-body">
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
