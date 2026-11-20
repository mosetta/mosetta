// SERVING A PROJECT OF THE PLATFORM'S — the host (host.ts) with the platform's routes plugged in:
// the CLI's sign-in and GitHub (the cabinet's), a person's own repositories, the project's tile
// palettes. No assistant is the host's: a site takes one as a palette (the platform's, as a
// service) — its turns, its tools, dictation and what it draws are that palette's own code. Every
// Worker of the platform's ends here — the dedicated one (one project, config from env), the shared
// one (a project found by host), the cabinet; a standalone host serves host.ts alone.
import type { FactoryGate } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { THostCapabilities } from '@mosetta/content/host';
import { GITHUB_PREFIX, handleGithub } from '@mosetta/github';
import { handleMembers, MEMBERS_PATH } from '../doors/members';
import type { IMembersHere } from '../doors/members';
import { handleScopes, SCOPES_PATH } from '../doors/scopes';
import type { IScopesHere } from '../doors/scopes';
import { editorsOnly, editorsOrGranted, hostCapabilitiesOf, hostNeedsEditors, serveHost } from '../host/host';
import type { IHostExtension } from '../host/host';
import { REPOSITORIES_GRANT } from '../host/hostConfigTypes';
import type { IHostConfig } from '../host/hostConfigTypes';
import { mayHere } from '../host/people';
import { ProjectPermissionsUnavailable } from '../permissions/projectPermissions';
import { personOf } from '../tokens/tokens';
import type { IFrontDoor, ISiteFront } from './frontDoor';
import { DISTRIBUTIONS_PATH, handlePalettesSwitch } from './palettesSwitch';
import type { IPalettesHere } from './palettesSwitch';
import type { IProvisioning } from './provisioning';
import { handleRepositories, REPOSITORIES_PATH } from './resources';
import type { IRepositoryReach } from './resources';

export { edgeCache, PROJECT_PATH, VISITOR_BODY_MAX, withDisabledDistributions, withDraftAccess, withPublicOrigin } from '../host/host';

/** the platform's config over the host's: a project of the platform's, with its registry and its services */
export interface IProjectConfig extends IHostConfig {
  /** the cabinet — the person's projects; null — the platform's own domain, if any */
  readonly cabinetOrigin?: string | null;
  /** the platform's own domain shown as its landing, the cabinet's old addresses sent on — the cabinet's Worker only */
  readonly frontDoor?: IFrontDoor | null;
  /** the cabinet's pages as a site of the platform's, this Worker in front of it — the cabinet's Worker only */
  readonly siteFront?: ISiteFront | null;
  /** the person's own repositories, to link one to this project; absent — no GitHub app here */
  readonly repositories?: IRepositoryReach | null;
  /** the platform's tile palettes the project switches on and off; absent — none here */
  readonly palettes?: IPalettesHere | null;
  /** the project's people and roles, managed from its site; absent — no list of them here */
  readonly members?: IMembersHere | null;
  readonly scopes?: IScopesHere | null;
  /** the person's projects and creating new ones — the platform's cabinet only; null elsewhere */
  readonly provisioning: IProvisioning | null;
}

/** what the platform keeps for the editor beyond the host's own — only what this project has */
function platformCapabilitiesOf(config: IProjectConfig): THostCapabilities {
  const declared: Partial<Record<keyof THostCapabilities, string>> = {};
  if (config.repositories) declared.repositories = REPOSITORIES_PATH;
  if (config.palettes) declared.palettes = DISTRIBUTIONS_PATH;
  if (config.members) declared.members = MEMBERS_PATH;
  if (config.identity?.invitationCommand) declared.invitations = '/__mosetta__/invitations';
  if (config.scopes) declared.scopes = SCOPES_PATH;
  return declared;
}

/** the platform's routes, plugged into the host */
export const platformRoutes: IHostExtension<IProjectConfig> = {
  capabilities: platformCapabilitiesOf,
  // the platform's own site — its projects list, where the workbench's way back leads
  describe: (config) => ({ platformOrigin: config.cabinetOrigin ?? (config.platformDomain ? `https://${config.platformDomain}` : null) }),
  needsEditors: (pathname) => [REPOSITORIES_PATH, DISTRIBUTIONS_PATH, MEMBERS_PATH, SCOPES_PATH, '/__mosetta__/invitations'].includes(pathname),
  async serve(request, config) {
    const { pathname } = new URL(request.url);
    if (pathname === '/__mosetta__/invitations') {
      return config.identity?.invitationCommand ? config.identity.invitationCommand(request)
        : new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
    }
    // the person's own repositories, to link one to the project (the platform's GitHub app) — for its editors
    // (a service the site granted them reads them for the person whose call it serves)
    if (pathname === REPOSITORIES_PATH) return editorsOrGranted(request, config, REPOSITORIES_GRANT, (session) => handleRepositories(request, personOf(session), config.repositories));
    // the platform's tile palettes this site takes — its editors see them, an owner switches them
    if (pathname === DISTRIBUTIONS_PATH) {
      return editorsOnly(request, config, (session) => handlePalettesSwitch(request, config.palettes, mayHere(config, session.sub, 'palettes.manage')));
    }
    // the site's people and roles — its people see them, whoever manages people changes them
    if (pathname === MEMBERS_PATH) return editorsOnly(request, config, (session) => handleMembers(request, config.members, { userId: session.sub, ceiling: config.people.get(session.sub) ?? [] }));
    if (pathname === SCOPES_PATH) return editorsOnly(request, config, (session) => handleScopes(request, config.scopes, { userId: session.sub, ceiling: config.people.get(session.sub) ?? [] }));
    // connecting a person's GitHub — the cabinet's
    if ((pathname === GITHUB_PREFIX || pathname.startsWith(`${GITHUB_PREFIX}/`)) && config.provisioning) return handleGithub(request);
    return null;
  },
};

/**
 * What this project's host keeps for the editor beyond the protocol's routes, by name → the path
 * where it answers: the host's own and the platform's — only what it can serve here.
 */
export function declaredCapabilities(config: IProjectConfig): THostCapabilities {
  return { ...hostCapabilitiesOf(config), ...platformCapabilitiesOf(config) };
}

/** the paths whose answer depends on who may edit — a Worker that loads editors lazily asks this */
export function needsEditors(request: Request, isEditingSurface: (url: URL) => boolean): boolean {
  const url = new URL(request.url);
  return hostNeedsEditors(url.pathname) || platformRoutes.needsEditors(url.pathname) || isEditingSurface(url);
}

export async function serveProject(request: Request, config: IProjectConfig, runner: FactoryGate, ctx: IHostContext | undefined): Promise<Response> {
  try {
    return await serveHost(request, config, runner, ctx, platformRoutes);
  } catch (error) {
    if (error instanceof ProjectPermissionsUnavailable) return error.response();
    throw error;
  }
}
