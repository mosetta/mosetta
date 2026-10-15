// What an image's node keeps — checked against IImageSettings; the build puts it into the block's
// catalog entry.
import { bindable, settingsOf, styles, z } from '@mosetta/settings';
import { IMAGE_PARTS } from './imageCommon';
import type { IImageSettings } from './imageCommon';

export const settings = settingsOf<IImageSettings>()(z.object({
  src: z.string().describe('the picture\'s full address: an uploaded picture\'s URL from the media store, or any public image ("https://example.com/photo.jpg"); empty — a placeholder box'),
  alt: bindable(z.string().describe('what the picture shows, in words, for readers who cannot see it and for search engines; plain text')),
  rounded: z.boolean().describe('true — rounded corners'),
  styles: styles(IMAGE_PARTS).optional(),
}).describe('An image: one picture from an address'));
