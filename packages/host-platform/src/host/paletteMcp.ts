import { parseTileId } from '@mosetta/core/naming';
import type { IDescribedAction } from '@mosetta/server-action/core';
import type { IOfferingModule } from '@mosetta/server-action/mcp';
import { PRIMARY_TILE_HOST, tileHostOf } from '@mosetta/stores';
import { TELEMETRY_MANAGE_PERMISSION } from '@mosetta/telemetry/management';
import type { IHostConfig } from './hostConfigTypes';
import { mayHere, maySomewhere } from './people';

const FORGE = '@mosetta/forge';
const TELEMETRY = '@mosetta/telemetry-app';
const names = new Map([
  ...['check_code', 'build_draft', 'release_code'].map((name) => [name, FORGE] as const),
  ...['site_health', 'telemetry_schema', 'telemetry_query', 'lookup_trace', 'list_dashboards', 'save_dashboard']
    .map((name) => [name, TELEMETRY] as const),
]);

/** The shared base catalog is visible before a project opts into either service. */
export function requiresPaletteConsent(palette: string): boolean {
  return palette === FORGE || palette === TELEMETRY;
}

export function isPaletteMcpQuery(request: Request, url: URL): boolean {
  return request.method === 'GET' && url.pathname === '/api/server-action/' && url.searchParams.get('mcp') === '1';
}

interface IAccess {
  readonly config: IHostConfig;
  readonly person: string;
}

function hasOperation({ config, person }: IAccess, permission: NonNullable<IDescribedAction['permission']>): boolean {
  return (permission.target === 'resource' ? maySomewhere : mayHere)(config, person, permission.name);
}

function telemetryAllowed({ config, person }: IAccess, readOnly: boolean): boolean {
  return Boolean(config.telemetry?.reader)
    && (readOnly || mayHere(config, person, TELEMETRY_MANAGE_PERMISSION) || mayHere(config, person, 'content.edit'));
}

function permitted({ config, person }: IAccess, pkg: string, action: IDescribedAction): boolean {
  const { permission, mcp } = action;
  if (!mcp || (names.has(mcp.name) && names.get(mcp.name) !== pkg)) return false;
  if (permission && !hasOperation({ config, person }, permission)) return false;
  if (pkg === FORGE) return Boolean(config.siteCode) && mayHere(config, person, mcp.name === 'release_code' ? 'code.release' : 'code.edit');
  if (pkg === TELEMETRY) return telemetryAllowed({ config, person }, mcp.readOnly === true);
  return Boolean(permission) || (mcp.readOnly === true ? maySomewhere(config, person, 'content.read') : maySomewhere(config, person, 'content.edit'));
}

function legacyOffer(action: IDescribedAction): IDescribedAction | null {
  return action.tool && names.has(action.tool) ? null : action;
}

async function approvedAction(access: IAccess, moduleId: string, action: IDescribedAction): Promise<IDescribedAction | null> {
  const { config } = access;
  const ref = parseTileId(moduleId);
  const { mcp, capabilities, optionalCapabilities } = action;
  if (!mcp || !ref || ref.facet !== 'server' || !capabilities || config.disabledDistributions?.includes(ref.pkg)
    || !/^[a-zA-Z0-9_-]{1,64}$/.test(mcp.name) || !permitted(access, ref.pkg, action)) return null;
  const provider = config.providers.find((entry) => entry.store === 'private-code' && entry.palettes?.includes(ref.pkg));
  const source = provider ? tileHostOf(provider) : PRIMARY_TILE_HOST;
  if (requiresPaletteConsent(ref.pkg) && source !== PRIMARY_TILE_HOST) return null;
  if (!config.actionCapabilityAdmission) return null;
  const outcome = await config.actionCapabilityAdmission({
    moduleId, actionName: action.name, source: { store: 'provider-private', path: moduleId, provider: source },
    capabilities, optionalCapabilities, endpoint: null,
  });
  if (outcome instanceof Response) return null;
  return { ...action, tool: mcp.name, description: mcp.description, readOnly: mcp.readOnly === true };
}

/** One host-bound identity and one strong project snapshot for the entire listing, including service callbacks. */
export async function paletteMcpListing(config: IHostConfig, response: Response): Promise<Response> {
  if (!response.ok) return response;
  const caller = await config.identity?.caller();
  const person = caller?.person.id;
  const current = caller?.current;
  const allowed = person && current && current.projectId === config.projectId && current.may.some((grant) => grant.projectId === config.projectId);
  const bounded = allowed ? { ...config, people: new Map([[person, current.may]]), scopeIds: current.scopeIds } : null;
  const listing = await response.json() as { modules: IOfferingModule[] };
  const namesTaken = new Set<string>();
  const duplicates = new Set<string>();
  const modules = await Promise.all(listing.modules.map(async (entry) => {
    const actions = await Promise.all(entry.actions.map(async (action) => {
      const offer = !action.mcp ? legacyOffer(action) : bounded ? await approvedAction({ config: bounded, person: person! }, entry.module, action) : null;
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
