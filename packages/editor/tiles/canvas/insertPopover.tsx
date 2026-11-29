// The INSERT POPOVER: a "+" pressed in the preview names a place, and the blocks that can go there
// open right beside it — search focused, ready to type. Before, the place was named in the preview
// and the block picked in a palette tab elsewhere in the workbench; the link between the two was
// a frame colour, and it was not obvious that the next step lived in another panel.
//
// The same picker the palette panel shows (content/blockPicker.tsx). Placed like the settings
// popover (popoverPlacement.ts) — beside the "+" where there is room, never over it. A pick
// inserts and spends the place, which closes the popover; Escape or × give the place back.
import type { ReactElement } from 'react';
import type { EditingSession, IInsertionPoint } from '@mosetta/content';
import { BlockPicker } from '../content/blockPicker';
import type { IPopoverPlacement } from './popoverPlacement';

/** tall enough for a search and a screenful of blocks; the room there is caps it */
const INSERT_POPOVER_HEIGHT = 420;

export function InsertPopover({ session, point, placement }: {
  readonly session: EditingSession;
  readonly point: IInsertionPoint;
  readonly placement: IPopoverPlacement;
}): ReactElement {
  const close = () => session.setInsertionPoint(null);
  const style = {
    left: `${placement.x}px`,
    top: `${placement.y}px`,
    width: `${placement.width}px`,
    height: `${Math.min(INSERT_POPOVER_HEIGHT, placement.maxHeight)}px`,
    ...(placement.fromBottom ? { transform: 'translateY(-100%)' } : {}),
  };
  return (
    <div className="canvas-view__settings canvas-view__insert"
         style={style}
         data-test-id="canvas-insert-popover"
         data-insert-side={placement.side}
         // the canvas's own pointer and key handling is for the page, not for the picker
         onMouseDown={(e) => e.stopPropagation()}>
      <div className="canvas-view__settings-head">
        {/* the place in the preview's own relative words ("add before heading") */}
        <span className="canvas-view__settings-name">{point.label ?? `insert into ${point.parentId}`}</span>
        <button type="button"
                className="canvas-view__settings-action"
                data-test-id="canvas-insert-close"
                data-tooltip="Close — nothing is inserted"
                aria-label="Close the block picker"
                onClick={close}>
          ×
        </button>
      </div>
      <div className="canvas-view__insert-body">
        <BlockPicker session={session}
                     point={point}
                     autoFocus
                     onCancel={close} />
      </div>
    </div>
  );
}
