// Video node: a file the browser plays as it is (mp4, webm) — from the project's media store on
// the CDN, or any address. No transcoding, no streaming service: `preload="metadata"` fetches
// only what the first frame and the length need, and the CDN answers the byte ranges a player asks.
import { defineComponentModule } from '@distrojs/react';
import { useSettings } from '@distrojs/react';
import { IVideoSettings } from './videoCommon';
import './video.styles.css';

export default defineComponentModule<IVideoSettings>({
  Component() {
    const { src, poster, controls, autoplay, loop, muted, rounded } = useSettings<IVideoSettings>();
    if (!src) return <div className="ui-video-placeholder">no video set</div>;
    return (
      <video className={rounded ? 'ui-video ui-video-rounded' : 'ui-video'}
             src={src}
             poster={poster || undefined}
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
