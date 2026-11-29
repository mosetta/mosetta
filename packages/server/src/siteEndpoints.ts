// The site's ADDRESSES as the factory gate serves them (endpoints.ts of @mosetta/content): a request
// whose route is an address's goes to the handler the address points at, the request whole. And
// what the site's modules OFFER — their actions that offer themselves as tools, their handlers — as
// their builds wrote it into the private catalog: listed for anybody (`GET /api/server-action/`),
// no module run for it. Pure functions over the published roots and the catalog.
import { endpointsOfRoots } from '@mosetta/content/roots';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import type { IEndpointEntry } from '@mosetta/content/endpoints';
import type { IEndpointCall, IModuleDescription } from '@mosetta/server-action/core';
import { compareVersions } from '@mosetta/content/versions';
import { workbenchRolesOf } from '@mosetta/content/workbench';
import type { TWorkbenchRoles } from '@mosetta/content/workbench';
import { PatternRouter } from './Router';

/** an address a request came to: its name, what it is, the route's parameters as filled */
export interface IMatchedEndpoint {
  readonly name: string;
  readonly entry: IEndpointEntry;
  readonly params: Readonly<Record<string, string | readonly string[]>>;
}

const router = new PatternRouter();

/** the site's address at the request's route — the most specific one; null: none is there */
export function matchEndpoint(roots: IBlueprintManifest, url: URL): IMatchedEndpoint | null {
  const endpoints = endpointsOfRoots(roots);
  if (!endpoints.length) return null;
  const byName = new Map(endpoints.map((e) => [e.name, e.entry]));
  const resolved = router.resolve(endpoints.map(({ name, entry }) => ({ pattern: entry.pattern, name, rev: 1 })), url);
  if (!resolved) return null;
  return { name: resolved.route.name, entry: byName.get(resolved.route.name)!, params: resolved.match.params };
}

/** what a handler is told of the address its request came to */
export function endpointCallOf(matched: IMatchedEndpoint): IEndpointCall {
  return {
    address: matched.name,
    pattern: matched.entry.pattern,
    params: matched.params,
    handler: matched.entry.handler ?? '',
    settings: matched.entry.settings ?? {},
  };
}

/**
 * A request to an address bound to an ACTION, as the action takes it: a call at the action's own
 * route — the body its input; a GET's (a HEAD's) query its input instead, a name given twice a list
 * — so an action needs nothing new to answer at an address.
 */
export function actionCallOf(request: Request, url: URL, actionPath: string): { url: string; method: string; body: string | null } {
  const reads = request.method === 'GET' || request.method === 'HEAD';
  if (!reads) return { url: new URL(actionPath, url).toString(), method: request.method, body: null };
  const input: Record<string, string | string[]> = {};
  for (const [name, value] of url.searchParams) {
    const held = input[name];
    input[name] = held === undefined ? value : Array.isArray(held) ? [...held, value] : [held, value];
  }
  return { url: new URL(actionPath, url).toString(), method: 'POST', body: JSON.stringify(input) };
}

const SERVER_MODULE_RE = /^(_ns_(.+?)_t_server_n_.+)_v_([A-Za-z0-9_]+)$/;

/** a module id's version as a version: `0_0_70` → `0.0.70` */
const versionOf = (raw: string): string => raw.replace(/_/g, '.');

/** the internal palettes of the catalog (the editor's): their modules are tools, always at their latest */
function internalPalettes(publicCatalog: Readonly<Record<string, unknown>>): Set<string> {
  const internal = new Set<string>();
  for (const entity of Object.values(publicCatalog)) {
    const e = entity as { reference?: { type?: string; namespace?: string }; internal?: unknown } | null;
    if (e?.reference?.type === 'distribution' && e.internal === true && e.reference.namespace) internal.add(e.reference.namespace);
  }
  return internal;
}

/** the newest version of every server module among `ids`, by its palette and name */
function latestServerModules(ids: Iterable<string>, keep: (palette: string) => boolean = () => true): Map<string, string> {
  const latest = new Map<string, { version: string; id: string }>();
  for (const id of ids) {
    const match = SERVER_MODULE_RE.exec(id);
    if (!match || !keep(match[2])) continue;
    const at = latest.get(match[1]);
    if (!at || compareVersions(versionOf(match[3]), at.version) > 0) latest.set(match[1], { version: versionOf(match[3]), id });
  }
  return new Map([...latest].map(([base, { id }]) => [base, id]));
}

/**
 * TOOLS are always their latest (as a page's root is, versionAlignment.ts): a server module of an
 * INTERNAL palette (the editor's — its MCP handler, its content tools) is answered at the newest
 * version the site's private catalogs hold, whatever version an address was made with — an update
 * of the editor reaches every address at once. The site's own modules stay as published.
 */
export function serverToolLeadOf(publicCatalog: Readonly<Record<string, unknown>>, privateIds: Iterable<string>): (module: string) => string {
  const internal = internalPalettes(publicCatalog);
  const latest = latestServerModules(privateIds, (palette) => internal.has(palette));
  return (module: string): string => {
    const match = SERVER_MODULE_RE.exec(module);
    return (match && latest.get(match[1])) || module;
  };
}

/** the address with its handler's module led by `lead` */
export const ledEndpoint = (matched: IMatchedEndpoint, lead: (module: string) => string): IMatchedEndpoint => ({
  ...matched,
  entry: { ...matched.entry, module: lead(matched.entry.module) },
});

/** a module of the site with what it offers, as the site lists it */
export interface IOfferingModule extends IModuleDescription {
  readonly module: string;
}

/**
 * What the site's server modules offer, as their builds described them: the newest version of each
 * module of a palette the site has connected — its actions (each with what it offers: a tool, an
 * address) and its handlers.
 */
export function offersOf(offers: ReadonlyMap<string, IModuleDescription>, disabled: readonly string[] = []): IOfferingModule[] {
  const latest = latestServerModules(offers.keys(), (palette) => !disabled.includes(palette));
  return [...latest.values()]
    .sort()
    .map((module) => ({ module, ...offers.get(module)! }))
    .filter((m) => m.actions.length || m.handlers.length);
}

/** a palette this site offers other sites as a service: its newest version, what it asks to call there, the parts it plays in a workbench */
export interface IOfferedService {
  readonly brand: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly grant: readonly string[];
  /** the parts the palette plays in a workbench — the assistant's turn, dictation, its tools, the icon drawn: `<tile>.<action>` */
  readonly workbench?: TWorkbenchRoles;
}

interface IServiceDistributionEntity {
  readonly reference?: { readonly type?: string; readonly namespace?: string; readonly version?: string };
  readonly title?: unknown;
  readonly description?: unknown;
  readonly service?: { readonly grant?: unknown };
  readonly workbench?: Record<string, unknown>;
}

function parseOfferedService(entity: unknown, holds: (id: string) => boolean): IOfferedService | null {
  const e = entity as IServiceDistributionEntity | null;
  const ref = e?.reference;
  if (ref?.type !== 'distribution' || !ref.namespace || !ref.version || !Array.isArray(e?.service?.grant)) return null;
  const serviceId = `_ns_${ref.namespace}_t_server_n_service_v_${ref.version.replace(/[^a-zA-Z0-9]/g, '_')}`;
  if (!holds(serviceId)) return null;
  const workbench = workbenchRolesOf(e.workbench);
  return {
    brand: ref.namespace,
    version: ref.version,
    title: typeof e.title === 'string' ? e.title : ref.namespace,
    ...(typeof e.description === 'string' ? { description: e.description } : {}),
    grant: e.service.grant.filter((g): g is string => typeof g === 'string'),
    ...(workbench ? { workbench } : {}),
  };
}

/**
 * The palettes this site offers as services: a distribution that says so (`service`) and whose
 * `service` server tile this site holds — the publisher's own (a site that takes a palette as a
 * service holds none of its server code). Its newest version each.
 */
export function servicesOffered(entities: readonly unknown[], holds: (id: string) => boolean): IOfferedService[] {
  const newest = new Map<string, IOfferedService>();
  for (const entity of entities) {
    const offered = parseOfferedService(entity, holds);
    if (!offered) continue;
    const held = newest.get(offered.brand);
    if (held && compareVersions(held.version, offered.version) >= 0) continue;
    newest.set(offered.brand, offered);
  }
  return [...newest.values()].sort((a, b) => a.brand.localeCompare(b.brand));
}

/** a private descriptor's offers, when its build wrote any */
export function descriptorOffers(descriptor: unknown): IModuleDescription | null {
  const offers = (descriptor as { offers?: { actions?: unknown; handlers?: unknown } } | null)?.offers;
  if (!offers || !Array.isArray(offers.actions) || !Array.isArray(offers.handlers)) return null;
  return { actions: offers.actions as IModuleDescription['actions'], handlers: offers.handlers as IModuleDescription['handlers'] };
}
