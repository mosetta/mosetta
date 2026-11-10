// What the cabinet's server module (`projects.server.ts`) and its blocks share: the action that
// lists the person's sites as the platform's registry knows them.
import { ServerActionToken } from '@mosetta/server-action/core';
import type { IProject } from './cabinet';

/** the person's sites, read from the registry by the site's own code — or why they were not */
export type TMySites
  = | { readonly ok: true; readonly sites: readonly IProject[]; readonly tookMs: number }
  | { readonly ok: false; readonly code: 'NO_REGISTRY' | 'REGISTRY_FAILED'; readonly message: string };

export const mySitesToken = new ServerActionToken<{}, TMySites>({ actionName: 'mySites', serverModuleName: 'projects' });

/** a new site: its record in the registry and the template's content copied into its folder — or why not */
export type TCreateSite
  = | { readonly ok: true; readonly id: string; readonly subdomain: string; readonly host: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** the site removed by its owner, who typed its address again — or why not */
export type TRemoveSite
  = | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string };

export const createSiteToken = new ServerActionToken<{ subdomain: string }, TCreateSite>({ actionName: 'createSite', serverModuleName: 'projects' });
export const removeSiteToken = new ServerActionToken<{ id: string; confirm: string }, TRemoveSite>({ actionName: 'removeSite', serverModuleName: 'projects' });
