import { ServerActionToken } from '@distrojs/server-action/core';

/** what the cabinet learned about one project — the project's own public description */
export interface IProjectCard {
  readonly host: string;
  readonly publicOrigin: string;
  readonly workbench: string;
  readonly pages: readonly { pattern: string; name: string; rev: number }[];
  readonly editor: boolean;
  /** the description could not be read (the project is down, or not a distrojs host) */
  readonly error?: string;
}

export type TProjectsResult
  = | { readonly ok: true; readonly login: string; readonly projects: readonly IProjectCard[] }
  | { readonly ok: false; readonly code: 'SIGN_IN_REQUIRED' };

export const projectsToken = new ServerActionToken<{}, TProjectsResult>({ actionName: 'projects', serverModuleName: 'cabinet' });
