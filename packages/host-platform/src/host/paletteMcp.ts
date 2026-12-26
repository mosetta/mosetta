import { parseTileId } from '@mosetta/core/naming';
import type { IDescribedAction } from '@mosetta/server-action/core';
import type { IOfferingModule } from '@mosetta/server-action/mcp';
import { PRIMARY_TILE_HOST, tileHostOf } from '@mosetta/stores';
import type { IHostConfig } from './hostConfigTypes';
import { mayHere, maySomewhere } from './people';
import { COLLECTOR, FORGE } from '../palettes/installedServices';
import { isTrustedSystemPaletteSource } from '../palettes/systemPaletteOwners';
import { isMcpActionDisabled } from './mcpPolicy';

const names = new Map<string, string>([FORGE, COLLECTOR].flatMap(({ palette, tools }) => tools.map((name) => [name, palette] as const)));

type TMcpProject = Pick<IHostConfig, 'projectId' | 'providers' | 'actionCapabilityAdmission' | 'disabledDistributions'
  | 'disabledExtensions' | 'mcpOverrides' | 'people' | 'scopeIds' | 'paletteService' | 'siteCode' | 'trustedServiceSources'>;

/** The shared base catalog is visible before a project opts into either service. */
export function requiresPaletteConsent(palette: string): boolean {
  return palette === FORGE.palette || palette === COLLECTOR.palette;
}

export function isPaletteMcpQuery(request: Request, url: URL): boolean {
  return request.method === 'GET' && url.pathname === '/api/server-action/' && url.searchParams.get('mcp') === '1';
}

interface IAccess {
  readonly config: TMcpProject;
  readonly person: string;
}

function hasOperation({ config, person }: IAccess, permission: NonNullable<IDescribedAction['permission']>): boolean {
  return (permission.target === 'resource' ? maySomewhere : mayHere)(config, person, permission.name);
}

function permitted({ config, person }: IAccess, pkg: string, action: IDescribedAction): boolean {
  const { permission, mcp } = action;
  if (!mcp || (names.has(mcp.name) && names.get(mcp.name) !== pkg)) return false;
  if (permission && !hasOperation({ config, person }, permission)) return false;
  if (pkg === FORGE.palette) return Boolean(config.siteCode) && mayHere(config, person, mcp.name === 'release_code' ? 'code.release' : 'code.edit');
  if (pkg === COLLECTOR.palette) return Boolean(config.paletteService)
    && (mcp.readOnly === true || mayHere(config, person, pkg + '.manage') || mayHere(config, person, 'content.edit'));
  return Boolean(permission) || (mcp.readOnly === true ? maySomewhere(config, person, 'content.read') : maySomewhere(config, person, 'content.edit'));
}

function actionSourceOf(config: TMcpProject, pkg: string): string {
  const provider = config.providers.find((entry) => entry.store === 'private-code' && entry.palettes?.includes(pkg));
  return provider ? tileHostOf(provider) : PRIMARY_TILE_HOST;
}

function mcpOverrideDisabled(config: TMcpProject, ref: NonNullable<ReturnType<typeof parseTileId>>, actionName: string): boolean {
  const source = actionSourceOf(config, ref.pkg);
  return isMcpActionDisabled({
    palette: ref.pkg,
    source,
    tile: ref.tile,
    actionName,
    disabledDistributions: config.disabledDistributions,
    disabledExtensions: config.disabledExtensions,
    mcpOverrides: config.mcpOverrides,
  });
}

function legacyOffer(access: IAccess | null, moduleId: string, action: IDescribedAction): IDescribedAction | null {
  // Fail-closed: never disclose built-in editor or legacy tools to anonymous, non-member, or cross-tenant callers.
  if (!access) return null;
  if (action.tool && names.has(action.tool)) return null;
  const ref = parseTileId(moduleId);
  if (ref && ref.facet === 'server' && mcpOverrideDisabled(access.config, ref, action.name)) return null;
  return action;
}

function toolsDisabled(config: TMcpProject, pkg: string, source: string): boolean {
  return config.disabledExtensions?.some((item) => item.palette === pkg && item.kind === 'point'
    && item.name === 'mosetta.mcp-tools' && (!item.source || item.source === source)) ?? false;
}

async function approvedAction(access: IAccess, moduleId: string, action: IDescribedAction): Promise<IDescribedAction | null> {
  const { config } = access;
  const ref = parseTileId(moduleId);
  const { mcp, capabilities, optionalCapabilities } = action;
  if (!mcp || !ref || ref.facet !== 'server' || !capabilities || config.disabledDistributions?.includes(ref.pkg)
    || !/^[a-zA-Z0-9_-]{1,64}$/.test(mcp.name) || !permitted(access, ref.pkg, action)) return null;
  const source = actionSourceOf(config, ref.pkg);
  if (toolsDisabled(config, ref.pkg, source) || mcpOverrideDisabled(config, ref, action.name)) return null;
  if (requiresPaletteConsent(ref.pkg) && !isTrustedSystemPaletteSource(source, ref.pkg, config.trustedServiceSources)) return null;
  if (!config.actionCapabilityAdmission) return null;
  const outcome = await config.actionCapabilityAdmission({
    moduleId, actionName: action.name, source: { store: 'provider-private', path: moduleId, provider: source },
    capabilities, optionalCapabilities, endpoint: null,
  });
  if (outcome instanceof Response) return null;
  return { ...action, tool: mcp.name, description: mcp.description, readOnly: mcp.readOnly === true };
}

/** Apply the same snapshot and consent checks to authenticated local and remote MCP listings. */
export async function approvedMcpListing(bounded: TMcpProject | null, person: string | null, response: Response): Promise<Response> {
  if (!response.ok) return response;
  const listing = await response.json() as { modules: IOfferingModule[] };
  const access = bounded && person ? { config: bounded, person } : null;
  const namesTaken = new Set<string>();
  const duplicates = new Set<string>();
  const modules = await Promise.all(listing.modules.map(async (entry) => {
    const actions = await Promise.all(entry.actions.map(async (action) => {
      const offer = !action.mcp
        ? legacyOffer(access, entry.module, action)
        : access ? await approvedAction(access, entry.module, action) : null;
      if (offer?.tool) {
        if (namesTaken.has(offer.tool)) duplicates.add(offer.tool);
        namesTaken.add(offer.tool);
      }
      return offer;
    }));
    return { ...entry, actions: actions.filter((action) => action !== null) };
  }));
  return Response.json({ modules: modules.map((entry) => ({
    ...entry, actions: entry.actions.filter((action) => !action.mcp || !duplicates.has(action.mcp.name)),
  })) }, { headers: { 'cache-control': 'no-store' } });
}

/** One host-bound identity and one strong project snapshot for the entire listing, including service callbacks. */
export async function paletteMcpListing(config: IHostConfig, response: Response): Promise<Response> {
  if (!response.ok) return response;
  const caller = await config.identity?.caller();
  const person = caller?.person.id;
  const current = caller?.current;
  const allowed = person && current && current.projectId === config.projectId && current.may.some((grant) => grant.projectId === config.projectId);
  const bounded = allowed ? { ...config, people: new Map([[person, current.may]]), scopeIds: current.scopeIds } : null;
  return approvedMcpListing(bounded, allowed ? person : null, response);
}
