import { SingleDiToken } from '@mosetta/di';
import type { ISiteCodeOfCall } from './core/hostContext';

/** Request-bound local API. The host chooses the project, caller and allowed operations. */
export interface IAdminApi {
  readonly origin: string;
  readonly code: ISiteCodeOfCall | null;
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** Require admin.api on the action. Missing delegation is an error, never a network fallback. */
export const ADMIN_API_TOKEN = new SingleDiToken<IAdminApi>('@mosetta/server-action/admin');

export { PLATFORM_TOKEN, PlatformControlError } from './server/platform';
export type {
  IPlatformAccount, IPlatformGithubDone, IPlatformGithubGo, IPlatformGithubStatus,
  IPlatformMoveIn, IPlatformOperations, IPlatformProject, IPlatformRepository,
  IPlatformSite, IPlatformSiteIcon, TPlatformGithubTo,
} from './server/platform';
export { createPlatformStartSchemas } from './server/platformStart';
export type {
  IPlatformStartAnswer, IPlatformStartBaseInput, IPlatformStartSchemas, TPlatformStartCommand, TPlatformStartInput,
} from './server/platformStart';
