// What a video's node keeps — checked against IVideoSettings; the build puts it into the block's
// catalog entry.
import { settingsOf, styles, z } from '@mosetta/settings';
import { VIDEO_PARTS } from './videoCommon';
import type { IVideoSettings } from './videoCommon';

export const settings = settingsOf<IVideoSettings>()(z.object({
  src: z.string().describe('the full address of a video file the browser plays as it is (mp4 or webm): an uploaded video\'s URL from the media store, or any public file; empty — a placeholder box'),
  poster: z.string().describe('the full address of a picture shown before the video plays; empty — none'),
  controls: z.boolean().describe('true — show the player\'s controls (play, sound, full screen)'),
  autoplay: z.boolean().describe('true — starts by itself when the page opens, and is then always muted: browsers let only silent videos start by themselves'),
  loop: z.boolean().describe('true — plays again from the start when it ends'),
  muted: z.boolean().describe('true — without sound'),
  rounded: z.boolean().describe('true — rounded corners'),
  styles: styles(VIDEO_PARTS).optional(),
}).describe('A video: one video file, played in the page'));
