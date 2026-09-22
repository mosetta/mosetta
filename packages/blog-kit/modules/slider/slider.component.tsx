// A slider is a container: its child blocks (images, usually) sit in a horizontal strip that
// snaps from one to the next. No script, no library — scroll-snap does the sliding.
import { defineComponentModule } from '@distrojs/react';
import { useChildren, useSettings } from '@distrojs/react';
import { ISliderSettings } from './sliderCommon';
import './slider.styles.css';

export default defineComponentModule<ISliderSettings>({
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
