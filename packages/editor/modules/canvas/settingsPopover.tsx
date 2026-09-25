// The selected block's settings, over the canvas: beside the block where there is room
// (popoverPlacement.ts), or expanded to the whole stage for a form that needs space (a long
// text, markdown). The same NodeSettings a settings panel would show — the canvas only decides
// where it goes.
import type { EditingSession, IEditingState } from '@distrojs/content';
import { NodeSettings } from '../content/nodeSettings';
import type { IPopoverPlacement } from './popoverPlacement';

const nameOf = (reference: string) => /_n_(.+?)_v_/.exec(reference)?.[1] ?? reference;

export function SettingsPopover({ session, state, placement, expanded, onExpand, reference }: {
  session: EditingSession;
  state: IEditingState;
  placement: IPopoverPlacement;
  expanded: boolean;
  onExpand(expanded: boolean): void;
  reference: string;
}) {
  const style = expanded
    ? undefined
    : {
      left: `${placement.x}px`,
      width: `${placement.width}px`,
      maxHeight: `${placement.maxHeight}px`,
      ...(placement.fromBottom
        ? { top: `${placement.y}px`, transform: 'translateY(-100%)' }
        : { top: `${placement.y}px` }),
    };
  return (
    <div className={`canvas-view__settings${expanded ? ' canvas-view__settings--expanded' : ''}`}
         style={style}
         data-test-id="canvas-settings"
         data-settings-side={expanded ? 'expanded' : placement.side}
         // the canvas's own pointer and key handling is for the page, not for the form
         onMouseDown={(e) => e.stopPropagation()}
         onKeyDown={(e) => {
           if (e.key === 'Escape' && expanded) {
             e.stopPropagation();
             onExpand(false);
           }
         }}>
      <div className="canvas-view__settings-head">
        <span className="canvas-view__settings-name">{nameOf(reference)}</span>
        <span className="canvas-view__settings-id">{state.selectedNodeId}</span>
        <button type="button"
                className="canvas-view__settings-action"
                data-test-id="canvas-settings-expand"
                title={expanded ? 'Back beside the block' : 'Expand: the whole canvas for this form'}
                aria-label={expanded ? 'Collapse settings' : 'Expand settings'}
                onClick={() => onExpand(!expanded)}>
          {expanded ? '⤡' : '⤢'}
        </button>
        <button type="button"
                className="canvas-view__settings-action"
                data-test-id="canvas-settings-close"
                title="Close (deselect the block)"
                aria-label="Close settings"
                onClick={() => session.selectNode(null)}>
          ×
        </button>
      </div>
      <div className="canvas-view__settings-body">
        <NodeSettings session={session}
                      state={state} />
      </div>
    </div>
  );
}
