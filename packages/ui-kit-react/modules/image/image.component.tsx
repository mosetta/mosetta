// Image node. Its looks live in image.styles.css (plain css, scoped by the pipeline) — the
// consumer-side styling path when the library's utility set isn't needed.
import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react/hooks';
import { IImageSettings } from './imageCommon';
import './image.styles.css';

export default defineComponentModule<IImageSettings>({
  Component() {
    const { src, alt, rounded } = useSettings<IImageSettings>();
    if (!src) return <div className="ui-image-placeholder">no image set</div>;
    return <img className={rounded ? 'ui-image ui-image-rounded' : 'ui-image'}
                src={src}
                alt={alt} />;
  },
  defaultSettings() {
    return { src: '', alt: '', rounded: true };
  },
});
