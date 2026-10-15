// What a script's node keeps — checked against IScriptSettings; the build puts it into the block's
// catalog entry.
import { settingsOf, z } from '@mosetta/settings';
import type { IScriptSettings } from './scriptCommon';

export const settings = settingsOf<IScriptSettings>()(z.object({
  src: z.string().regex(/^\s*(https:\/\/\S+)?\s*$/).describe('the script\'s address, https only ("https://plausible.io/js/script.js"); the tag is written with defer, and never in the editor\'s preview; "" — nothing is written'),
  attributes: z.string().describe('extra attributes of the tag, one name=value per line, the value as it is, without quotes ("data-domain=example.com\\ndata-website-id=4f2a…"); a line whose name starts with "on" (an event handler), is "src" or is no plain attribute name is dropped'),
}).describe('An external script tag in the page\'s head — the site\'s analytics (Plausible, Umami, DataFast…), placed once in a layout; only a script by its https address, no inline code; draws nothing for a visitor and takes no children'));
