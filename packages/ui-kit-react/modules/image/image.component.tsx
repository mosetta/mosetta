// Image node. Its looks live in image.styles.css (plain css, scoped by the pipeline) — the
// consumer-side styling path when the library's utility set isn't needed.
import { defineComponentModule, useStyler } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { IImageSettings } from './imageCommon';
import './image.styles.css';

export default defineComponentModule<IImageSettings>({
  Component() {
    const styler = useStyler();
    const { src, alt, rounded } = useSettings<IImageSettings>();
    if (!src) return <div className="ui-image-placeholder">no image set</div>;
    return <img {...styler.part('root')}
                className={rounded ? 'ui-image ui-image-rounded' : 'ui-image'}
                src={src}
                alt={alt} />;
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { alt: 'text' },
  defaultSettings() {
    // a real sample, not an empty placeholder: the hmac-pinned picsum URL is stable, and the
    // dimensions (200×300) ride in the URL itself
    return {
      src: 'https://fastly.picsum.photos/id/237/200/300.jpg?hmac=TmmQSbShHz9CdQm0NkEjx1Dyh_Y984R9LpNrpvH2D_U',
      alt: 'A black puppy looking up (sample image, 200×300)',
      rounded: true,
    };
  },
});
