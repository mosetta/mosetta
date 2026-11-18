/**
 * @doc Video
 *
 * One video file played in the page as the browser plays it: an mp4 or webm uploaded to the site's
 * media store, or any public file. No streaming service and no conversion — until the reader
 * plays it, the page loads only what the first frame and the length need, and a poster picture may
 * stand in before. The player's controls, autoplay, loop, sound and corners are settings. It holds
 * no other blocks and needs no theme.
 */

/**
 * @topic Playing
 *
 * With `controls` the browser's own player shows play, sound and full screen. `autoplay` starts
 * the video when the page opens — always without sound, as browsers let only silent videos start
 * on their own; with `loop` and a short clip it makes a moving background. `muted` silences a
 * video the reader starts too. On a phone the video plays inside the page rather than taking over
 * the screen. The file is played as it is, with no conversion: keep to mp4 or webm.
 */

/**
 * @topic In the editor
 *
 * Where the site has a media store, the form offers an upload for the video (mp4 or webm) and
 * another for the poster picture; each file's public address lands in `src` or `poster`. Pasting
 * addresses works just as well.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the player: full width by default, on a black background; `aspectRatio` and
 * `objectFit` cover fix its shape before the file's size is known, `borderRadius` its corners.
 */

/**
 * @pitfall A video without an address
 *
 * An empty `src` renders a dashed "no video set" box — on the published page as well as in the
 * editor. A new video block starts empty: upload a file or paste an address before publishing.
 */

// Video node: a file the browser plays as it is (mp4, webm) — from the project's media store on
// the CDN, or any address. No transcoding, no streaming service: `preload="metadata"` fetches
// only what the first frame and the length need, and the CDN answers the byte ranges a player asks.
import { defineComponentSide, useStyler, useMediaSource } from '@mosetta/react';
import { useSettings } from '@mosetta/react';
import { IVideoSettings } from './videoCommon';
import './video.styles.css';

export default defineComponentSide<IVideoSettings>({
  Component() {
    const styler = useStyler();
    const { src, poster, controls, autoplay, loop, muted, rounded } = useSettings<IVideoSettings>();
    const source = useMediaSource(src);
    const posterSource = useMediaSource(poster);
    if (!src) return <div className="ui-video-placeholder">no video set</div>;
    return (
      <video {...styler.part('root')}
             className={rounded ? 'ui-video ui-video-rounded' : 'ui-video'}
             src={source}
             poster={posterSource || undefined}
             controls={controls}
             autoPlay={autoplay}
             // a browser starts a video by itself only when it is silent
             muted={muted || autoplay}
             loop={loop}
             playsInline
             preload="metadata" />
    );
  },
  defaultSettings() {
    return { src: '', poster: '', controls: true, autoplay: false, loop: false, muted: false, rounded: true };
  },
});
