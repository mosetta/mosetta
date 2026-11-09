/**
 * @doc Slider
 *
 * A horizontal strip of its children — image blocks, usually — that scrolls sideways and snaps
 * from one child to the next, with no script: the browser's own scroll snapping does the sliding.
 * The strip is `height` pixels tall and every child is as tall as the strip. It holds as many
 * children as you like and nothing else.
 */

/**
 * @pitfall An empty strip is invisible
 *
 * A slider without children renders an empty box of its height and nothing in it — no hint, in
 * the preview either. Put at least one image block inside; the block's own preview in the palette
 * shows three sample pictures for the same reason.
 */

// A slider is a container: its child blocks (images, usually) sit in a horizontal strip that
// snaps from one to the next. No script, no library — scroll-snap does the sliding.
import { defineComponentSide } from '@mosetta/react';
import { useChildren, useSettings } from '@mosetta/react';
import { ISliderSettings } from './sliderCommon';
import './slider.styles.css';

export default defineComponentSide<ISliderSettings>({
  Component() {
    const { height } = useSettings<ISliderSettings>();
    const children = useChildren({ max: 'many' });
    return (
      <div className="blog-slider"
           style={{ height: `${height}px` }}>
        {children}
      </div>
    );
  },
  defaultSettings() {
    return { height: 320 };
  },
});
