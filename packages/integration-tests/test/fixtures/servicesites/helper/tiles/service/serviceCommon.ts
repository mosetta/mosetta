import { ServerActionToken } from '@mosetta/server-action/core';

/** what the publisher's host asks when a site wants the palette as a service */
export interface IInstallAsked {
  readonly consumer: string;
  readonly version: string;
  readonly grant: readonly string[];
  readonly person?: { readonly id: string; readonly via: string; readonly login: string };
}

export const installToken = new ServerActionToken<IInstallAsked, { ok: boolean; message?: string }>({ actionName: 'install' });
