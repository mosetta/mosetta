// What the site's server module (`site.server.ts`) and the settings of a site share: its icon, set
// by the cabinet's own code — a picture copied in, one drawn by a model, or none.
import { ServerActionToken } from '@mosetta/server-action/core';
import { ACCOUNT_TAG } from '../projects/projectsCommon';

/** what the icon of a site of the person's is to be */
export interface IIconAsk {
  readonly id: string;
  /** a picture's https address to copy in — the old site's favicon, an address the person gave */
  readonly url?: string;
  /** drawn by a model — when there is no picture, or it could not be read */
  readonly draw?: boolean;
  /** none: mosetta's own again */
  readonly remove?: boolean;
  /** what the site is, for the drawing */
  readonly about?: string;
  /** its colours, most used first, for the drawing */
  readonly colors?: readonly string[];
}

/** the icon set — its address, null for none — or why not */
export type TSiteIcon
  = | { readonly ok: true; readonly icon: string | null }
  | { readonly ok: false; readonly code: string; readonly message: string };

export const siteIconToken = new ServerActionToken<IIconAsk, TSiteIcon>({ actionName: 'siteIcon', serverModuleName: 'site', invalidates: [ACCOUNT_TAG] });
