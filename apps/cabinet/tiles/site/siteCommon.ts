import { ServerActionToken } from '@mosetta/server-action/core';
import type { ISiteIconAsk } from '@mosetta/content/siteIconMutations';
import { ACCOUNT_TAG } from '../projects/projectsCommon';

/** A target selector, never membership or storage authority. Root reads the actual primary project. */
export interface IIconAsk extends ISiteIconAsk { readonly id: string }
export type TSiteIcon = { readonly ok: true; readonly icon: string | null }
  | { readonly ok: false; readonly code: string; readonly message: string };
export const siteIconToken = new ServerActionToken<IIconAsk, TSiteIcon>({ actionName: 'siteIcon', serverModuleName: 'site', invalidates: [ACCOUNT_TAG] });
