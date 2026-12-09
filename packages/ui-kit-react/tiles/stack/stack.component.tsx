/**
 * @doc Stack
 *
 * Its child blocks in one column or one row, evenly spaced: the plain way to put blocks together
 * when a {@link section}'s column or a {@link columns} grid is more than needed. Vertical by
 * default with a medium gap; horizontal for a row of buttons or tags. It has no words of its own
 * and needs no theme.
 */

/**
 * @topic Direction, gap and alignment
 *
 * `direction` sets the axis: vertical — one under another; horizontal — side by side in one row,
 * which does not wrap. `gap` is one of four steps — none, 8px, 16px, 24px; for another measure set
 * `gap` in the styles instead. `align` lines the children up across the axis: in a vertical stack
 * `stretch` makes each as wide as the stack and `center` centres them; in a horizontal one it
 * aligns their tops, middles or bottoms, or stretches them to one height.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the stack itself: background, padding, width and a `gap` of any measure, per
 * state. A `mobile` state with `flexDirection` column turns a row into a column on a phone.
 */

/**
 * @pitfall An empty stack shows nothing
 *
 * A stack without children renders as nothing on the page and in the canvas — no box, no hint.
 * Give it children or remove it.
 */

// Composition node: lays out its tree children (default slot) via the library Stack.
import { defineComponentSide, useChildren, useIsPreviewMode, useSettings, useStyler } from '@mosetta/react';
import { Stack } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/stack.css';
import { IStackSettings } from './stackCommon';
import './stack.styles.css';

export default defineComponentSide<IStackSettings>({
  Component() {
    const styler = useStyler();
    const { direction, gap, align } = useSettings<IStackSettings>();
    const children = useChildren({ max: 'many' });
    const preview = useIsPreviewMode();
    const empty = !children || (Array.isArray(children) && children.length === 0);
    return (
      <Stack {...styler.part('root')}
             className="dui-root"
             direction={direction}
             gap={gap}
             align={align}>
        {preview && empty ? <div className="ui-stack__placeholder">Stack — drop blocks here</div> : children}
      </Stack>
    );
  },
  defaultSettings() {
    return { direction: 'vertical', gap: 'md', align: 'stretch' };
  },
});
