// What the cabinet's server module (`projects.server.ts`) and its blocks share: the action that
// lists the person's sites as the platform's registry knows them.
import { ServerActionToken } from '@mosetta/server-action/core';
import type { IProject } from './cabinet';

/** the person's sites, read from the registry by the site's own code — or why they were not */
export type TMySites
  = | { readonly ok: true; readonly sites: readonly IProject[]; readonly tookMs: number }
  | { readonly ok: false; readonly code: 'NO_REGISTRY' | 'REGISTRY_FAILED'; readonly message: string };

export const mySitesToken = new ServerActionToken<{}, TMySites>({ actionName: 'mySites', serverModuleName: 'projects' });
