/**
 * @doc Image
 *
 * One picture from an address: a picture uploaded to the site's media store, or any public image
 * on the web. It renders at its own size, shrunk to fit the width it is given, with rounded
 * corners by default. The alternative text says what the picture shows for readers who cannot see
 * it and for search engines; it may be a translation reference. It holds no other blocks and
 * needs no theme.
 */

/**
 * @topic In the editor
 *
 * Where the site has a media store, the form offers "Upload a picture": the file goes up and its
 * public address lands in `src`; an empty `alt` takes the file's name, to be rewritten in words.
 * Pasting an address into `src` works just as well.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the picture itself. Width, aspect ratio and fit together crop it to a shape:
 * `width` 100%, `aspectRatio` 16 / 9 and `objectFit` cover make a banner of any picture; `borderRadius`
 * and `boxShadow` frame it. A `mobile` state can give a phone another width.
 */

/**
 * @pitfall No picture, or the sample one
 *
 * An empty `src` renders a dashed "no image set" box — on the published page as well as in the
 * editor, since there is no picture to show. A new image block starts with a sample picture of a
 * puppy instead: it is a stand-in, not the site's own, and goes live as it is unless replaced.
 */

// Image node. Its looks live in image.styles.css (plain css, scoped by the pipeline) — the
// consumer-side styling path when the library's utility set isn't needed.
import { defineComponentSide, useStyler, useMediaSource } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { IImageSettings } from './imageCommon';
import './image.styles.css';

export default defineComponentSide<IImageSettings>({
  Component() {
    const styler = useStyler();
    const { src, alt, rounded } = useSettings<IImageSettings>();
    const source = useMediaSource(src);
    if (!src) return <div className="ui-image-placeholder">no image set</div>;
    return <img {...styler.part('root')}
                className={rounded ? 'ui-image ui-image-rounded' : 'ui-image'}
                src={source}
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
