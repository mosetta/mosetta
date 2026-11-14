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

/** what the one-off carry of the sites' icons did, by site */
export interface ICarriedIcons {
  /** the sites whose icon was copied into their own content */
  readonly carried: readonly string[];
  /** the sites that keep an icon of their own already */
  readonly kept: readonly string[];
  /** the sites whose icon could not be read any more, with why */
  readonly failed: readonly { readonly site: string; readonly message: string }[];
}

/**
 * ONE-OFF: the sites' icons carried from where the platform's registry kept them (an address in
 * `projects.icon`) into each site's own content. Again changes nothing. For the cabinet's editors —
 * the platform's owner; goes, with the column, once every installation is carried.
 */
export const carryIconsToken = new ServerActionToken<{}, ICarriedIcons>({ actionName: 'carryIcons', serverModuleName: 'site', invalidates: [ACCOUNT_TAG] });

export const siteIconToken = new ServerActionToken<IIconAsk, TSiteIcon>({ actionName: 'siteIcon', serverModuleName: 'site', invalidates: [ACCOUNT_TAG] });

/**
 * The cabinet's own permission: to run the platform's one-off operator actions (carrying data over
 * when a release changes where it is kept). A palette names its permissions under its own first
 * word; this one is held by the owners of the platform's own project — the cabinet's, where they may
 * everything — and by whoever a role of that project gives it to.
 */
export const CABINET_OPERATE = 'cabinet.operate';
