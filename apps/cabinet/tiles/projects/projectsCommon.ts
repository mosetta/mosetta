// What the cabinet's server module (`projects.server.ts`) and its blocks share: the person's account
// as the platform's registry knows it, and making and removing a site.
import { ServerActionToken } from '@mosetta/server-action/core';
import type { IAccount } from './cabinet';

/** the queries of the account carry it: a site made, removed or changed asks them again */
export const ACCOUNT_TAG = 'account';

/** the person's account — their sites, how many they may make, the platform's palettes — or why not */
export type TMyAccount
  = | { readonly ok: true; readonly account: IAccount }
  | { readonly ok: false; readonly code: 'SIGN_IN_REQUIRED' | 'NO_PROVISIONING' | 'REGISTRY_FAILED'; readonly message: string };

export const myAccountToken = new ServerActionToken<{}, TMyAccount>({ actionName: 'myAccount', serverModuleName: 'projects', tags: [ACCOUNT_TAG] });

/** a new site: its record in the registry and the template's content copied into its folder — or why not */
export type TCreateSite
  = | { readonly ok: true; readonly id: string; readonly subdomain: string; readonly host: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** the site removed by its owner, who typed its address again — or why not */
export type TRemoveSite
  = | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string };

export const createSiteToken = new ServerActionToken<{ requestId: string; subdomain: string }, TCreateSite>({ actionName: 'createSite', serverModuleName: 'projects', invalidates: [ACCOUNT_TAG] });
export const removeSiteToken = new ServerActionToken<{ id: string; confirm: string }, TRemoveSite>({ actionName: 'removeSite', serverModuleName: 'projects', invalidates: [ACCOUNT_TAG] });
