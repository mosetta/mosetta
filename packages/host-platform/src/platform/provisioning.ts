import { compareVersions } from '@mosetta/content/versions';
import { GENERATION_PATH } from '@mosetta/content/paths';
import { readSiteIcon, siteIconAddress } from '@mosetta/content/siteIcon';
import { limitOf, subdomainIssue } from '@mosetta/tenancy';
import { AccessPolicy, RolePolicy } from '@mosetta/server-action/access';
import type { IProjectAllowance, IOperationDefinition } from '@mosetta/server-action/access';
import { SITE_PERMISSIONS } from '@mosetta/content/access';
import type { IPerson, IProjectDeletion, IProjectRecord, IProjectRegistry, IRoleGrant, IUserRef, TProjectMode, TProjectStatus } from '@mosetta/tenancy';
import { ConnectorHandle, parseStoreConnectors, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';

// CREATING A PROJECT — the platform's own operation, done by the host and never by an isolate:
// the registry and the shared bucket are the platform's keys. A project is a registry record and
// content copied from the TEMPLATE project — itself an ordinary project, edited in its own
// workbench like any other.

/** the few operations a copy and a removal need of a content store */
export interface IContentStore {
  list(prefix: string): Promise<readonly { key: string }[]>;
  get(key: string): Promise<Response>;
  put(key: string, body: string, meta: { contentType?: string }): Promise<Response>;
  delete(key: string): Promise<Response>;
}

/** what a removal needs of a project's store: what is there, and taking it away */
export interface IRemovableStore {
  list(prefix: string): Promise<readonly { key: string }[]>;
  delete(key: string): Promise<Response>;
}

export interface IProvisioning {
  /** The Root private lifecycle retires a site without deleting retained data. */
  readonly supportsRetirement?: boolean;
  readonly registry: IProjectRegistry;
  /** Atomic, credential-bound primary admission before status or external deletion. */
  readonly deletion?: IProjectDeletion;
  /** Current operations of the project's connected palettes, also used by its role editor. */
  readonly permissions?: (project: IProjectRecord) => Promise<readonly IOperationDefinition[]>;
  /** the content store of a project, as the platform reaches it (credentials included) */
  readonly contentOf: (project: IProjectRecord) => IContentStore;
  /**
   * the project's stores a removal empties — its content, its media — each scoped to the project
   * alone (a store that is not throws: a removal never reaches past the project's folder); absent,
   * projects are not removed here
   */
  readonly removalOf?: (project: IProjectRecord) => readonly IRemovableStore[];
  /** the address of the project new ones are copied from */
  readonly templateSubdomain: string;
  /** the domain shared projects live under (`mosetta.app`) */
  readonly projectsDomain: string;
  /** the platform's own domain (`mosetta.org`) — where the first, dedicated projects live */
  readonly platformDomain: string | null;
  /** the distributions the platform's code brings — what a project may connect; none known: [] */
  readonly distributions?: () => Promise<readonly IPlatformDistribution[]>;
  /** how many projects a person may own before anybody set a limit for them; absent — none (by invitation) */
  readonly newcomerLimit?: number;
}

/** a distribution of the platform as a project's owner chooses it */
export interface IPlatformDistribution {
  readonly namespace: string;
  readonly title: string;
  readonly description?: string;
  readonly iconUrl?: string;
  readonly coverUrl?: string;
  readonly source?: string;
  /** the one others are built on: always connected, no switch */
  readonly base: boolean;
}

/** the catalog's distribution entities as an owner chooses them — the editor's own left out */
export function platformDistributionsOf(catalog: unknown, base: string): IPlatformDistribution[] {
  if (!Array.isArray(catalog)) return [];
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const file = (id: string, name: unknown) => (typeof name === 'string' && name ? `${base}modules/${id}/${name}` : undefined);
  type TEntry = { id?: unknown; reference?: { type?: unknown; namespace?: unknown; version?: unknown }; [key: string]: unknown };
  // the catalog names every released version of a distribution: one is shown — its newest
  const newest = new Map<string, TEntry>();
  for (const entry of catalog as TEntry[]) {
    if (entry?.reference?.type !== 'distribution' || entry.internal === true || typeof entry.id !== 'string' || typeof entry.reference.namespace !== 'string') continue;
    const held = newest.get(entry.reference.namespace);
    const versionOf = (e: TEntry): string => (typeof e.reference?.version === 'string' ? e.reference.version : '0');
    if (!held || compareVersions(versionOf(entry), versionOf(held)) > 0) newest.set(entry.reference.namespace, entry);
  }
  return [...newest.values()].flatMap((entry) => {
    if (typeof entry.id !== 'string' || typeof entry.reference?.namespace !== 'string') return [];
    const id = entry.id;
    const optional = Object.fromEntries(Object.entries({
      description: text(entry.description),
      iconUrl: file(id, entry.icon),
      coverUrl: file(id, entry.cover),
      source: text(entry.source),
    }).filter(([, value]) => value !== undefined));
    return [{ namespace: entry.reference.namespace, title: text(entry.title) ?? entry.reference.namespace, base: entry.base === true, ...optional }];
  });
}

export type TProvisionResult
  = | { readonly ok: true; readonly project: IProjectRecord }
  | {
    readonly ok: false;
    readonly code: 'INVALID_SUBDOMAIN' | 'SUBDOMAIN_TAKEN' | 'LIMIT_REACHED' | 'TEMPLATE_MISSING' | 'SEED_FAILED';
    readonly message: string;
  };

/** what a person sees of one of their projects */
export interface IProjectSummary {
  readonly id: string;
  readonly subdomain: string;
  /** the namespace of its own code — the default scope of its secrets */
  readonly namespace: string;
  readonly host: string;
  readonly status: TProjectStatus;
  readonly mode: TProjectMode;
  /** the roles the person holds there, by name */
  readonly roles: readonly string[];
  /** where the pages are published when not at the site itself (a client's domain), else null */
  readonly publicOrigin: string | null;
  /** the address of its own icon, else null — its mosaic stands in */
  readonly icon: string | null;
  /** the distributions it disconnected, by namespace */
  readonly disabledDistributions: readonly string[];
  /** the person may remove it (`site.remove`): a shared project, not the template */
  readonly removable: boolean;
  /** the person sets its secrets (`secrets.manage`): a shared project (its host seals them) */
  readonly secrets: boolean;
}

export interface IAccountSummary {
  /** the person's id — what the platform knows them by */
  readonly id: string;
  readonly login: string;
  /** how many projects the person may own */
  readonly limit: number;
  /** how many they own */
  readonly owned: number;
  /** the domain a new project's address goes under */
  readonly projectsDomain: string;
  readonly projects: readonly IProjectSummary[];
  /** the platform's distributions — what an owner connects and disconnects */
  readonly distributions: readonly IPlatformDistribution[];
}

// the drafts of the template are its editors' work in progress, not a starting point
const copied = (key: string): boolean => !/(^|\/)drafts\//.test(key);
const COPY_BATCH = 8;
const CONFIG_KEY = 'config.json';

/** where a project is served: shared ones under the projects' domain, dedicated ones under the platform's */
export function hostOf(project: IProjectRecord, p: Pick<IProvisioning, 'projectsDomain' | 'platformDomain'>): string {
  return project.mode === 'dedicated' && p.platformDomain ? `${project.subdomain}.${p.platformDomain}` : `${project.subdomain}.${p.projectsDomain}`;
}

/** a project's content as JSON documents — what its memory and its icon are kept as */
export function contentDocuments(store: IContentStore): { read(path: string): Promise<unknown>; write(path: string, json: unknown): Promise<void>; delete(path: string): Promise<void> } {
  const settled = async (res: Response, what: string): Promise<void> => {
    await res.body?.cancel();
    if (!res.ok) throw new Error(`the content store refused ${what}: ${res.status}`);
  };
  return {
    read: async (path) => {
      const res = await store.get(path);
      if (res.ok) return await res.json() as unknown;
      await res.body?.cancel();
      return null;
    },
    write: async (path, json) => settled(await store.put(path, JSON.stringify(json), { contentType: 'application/json; charset=utf-8' }), `writing ${path}`),
    delete: async (path) => settled(await store.delete(path), `deleting ${path}`),
  };
}

/**
 * A project's content told that the live site changed (its generation marker rewritten): what its
 * readers kept — the pages' renders, the site's icon — is read anew.
 */
export async function markSiteChanged(store: IContentStore): Promise<void> {
  await contentDocuments(store).write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
}

/** the address of a project's own icon on its site — null: it has none (or its content could not be read) */
async function siteIconOf(p: IProvisioning, project: IProjectRecord): Promise<string | null> {
  try {
    const own = await readSiteIcon(contentDocuments(p.contentOf(project)));
    return own ? `https://${hostOf(project, p)}${siteIconAddress(own.tag)}` : null;
  } catch {
    return null;
  }
}

/** what the roles a person holds on a project let them do there: each opened — the project's own roles beside the ones every project has */
export async function mayOn(registry: Pick<IProjectRegistry, 'roleState'>, projectId: string, grants: readonly IRoleGrant[], operations: readonly IOperationDefinition[] = SITE_PERMISSIONS): Promise<IProjectAllowance[]> {
  const state = await registry.roleState(projectId);
  return state ? new RolePolicy(projectId, state.roles, state.scopeIds, operations).expand(grants) : [];
}

/** whether the person may `permission` on the project, by the roles they hold there */
export async function mayThere(registry: Pick<IProjectRegistry, 'roleState'>, projectId: string, person: IUserRef, permission: string, operations: readonly IOperationDefinition[] = SITE_PERMISSIONS): Promise<boolean> {
  const state = await registry.roleState(projectId);
  if (!state) return false;
  const held = state.members.filter((member) => member.userId === person.id).map(({ roleId }) => ({ roleId }));
  return new AccessPolicy(projectId, state.scopeIds).can({ may: new RolePolicy(projectId, state.roles, state.scopeIds, operations).expand(held) }, permission, '*');
}

const operationsOf = (p: IProvisioning, project: IProjectRecord): Promise<readonly IOperationDefinition[]> => p.permissions
  ? p.permissions(project) : Promise.resolve(SITE_PERMISSIONS);

export async function accountOf(p: IProvisioning, person: IPerson, access?: (project: IProjectRecord) => Promise<readonly IProjectAllowance[] | null>, interactiveQuota?: { readonly owned: number; readonly limit: number }): Promise<IAccountSummary> {
  const [user, memberships, distributions] = await Promise.all([
    p.registry.user(person),
    p.registry.listFor(person),
    // the platform's catalog unreadable: the projects still show, without the switches
    p.distributions ? p.distributions().catch(() => []) : Promise.resolve([]),
  ]);
  const candidates = memberships.filter(({ project })=>project.status === 'active' && project.ready === true && !project.retired);
  const bounds = access ? new Map(await Promise.all(candidates.map(async ({ project }) => [project.id, await access(project)] as const))) : null;
  const shown = bounds ? candidates.filter(({ project }) => bounds.get(project.id) !== null) : candidates;
  const opCache = new Map<string, Promise<readonly IOperationDefinition[]>>();
  const cachedOperationsOf = (project: IProjectRecord): Promise<readonly IOperationDefinition[]> => {
    if (!p.permissions) return Promise.resolve(SITE_PERMISSIONS);
    const key = JSON.stringify([project.palettes ?? [], project.servedPalettes ?? [], [...(project.disabledDistributions ?? [])].sort()]);
    let held = opCache.get(key);
    if (!held) {
      held = operationsOf(p, project);
      opCache.set(key, held);
    }
    return held;
  };
  // each site's own icon and permissions, fetched in parallel
  const [icons, mays] = await Promise.all([
    Promise.all(shown.map(({ project }) => siteIconOf(p, project))),
    bounds
      ? Promise.resolve(shown.map(({ project }) => bounds.get(project.id)!))
      : Promise.all(shown.map(async ({ project, grants }) => mayOn(p.registry, project.id, grants, await cachedOperationsOf(project)))),
  ]);
  return {
    id: person.id,
    login: person.login,
    limit: interactiveQuota?.limit ?? user?.projectLimit ?? limitOf(p.newcomerLimit),
    owned: interactiveQuota?.owned ?? mays.filter((may)=>may.some((one)=>one.permission === '*' && one.scopeId === '*')).length,
    projectsDomain: p.projectsDomain,
    projects: shown.map(({ project, grants }, i) => ({
      id: project.id,
      subdomain: project.subdomain,
      namespace: project.namespace,
      host: hostOf(project, p),
      status: project.status,
      mode: project.mode,
      roles: [...new Set(grants.map((grant) => grant.roleId))],
      publicOrigin: project.publicOrigin ?? null,
      icon: icons[i],
      disabledDistributions: project.disabledDistributions ?? [],
      removable: new AccessPolicy(project.id, []).can({ may: mays[i] }, 'site.remove', '*') && project.mode === 'shared' && project.subdomain !== p.templateSubdomain && Boolean(p.supportsRetirement || p.removalOf),
      // who manages its secrets sets them — its host seals them (a dedicated site keeps its own)
      secrets: new AccessPolicy(project.id, []).can({ may: mays[i] }, 'secrets.manage', '*') && project.mode === 'shared',
    })),
    distributions,
  };
}

export type TDistributionsResult
  = | { readonly ok: true }
  | { readonly ok: false; readonly code: 'NO_SUCH_PROJECT' | 'OWNER_ONLY' | 'UNKNOWN_DISTRIBUTION' | 'BASE_DISTRIBUTION'; readonly message: string };

/** what is wrong with turning these palettes off — one the platform has not, or the base one; null: nothing */
export function distributionsIssue(known: readonly IPlatformDistribution[], disabled: readonly string[]): { code: 'UNKNOWN_DISTRIBUTION' | 'BASE_DISTRIBUTION'; message: string } | null {
  for (const namespace of disabled) {
    const found = known.find((d) => d.namespace === namespace);
    if (!found) return { code: 'UNKNOWN_DISTRIBUTION', message: `the platform has no distribution ${namespace}` };
    if (found.base) return { code: 'BASE_DISTRIBUTION', message: `${namespace} is the one the others are built on — it stays connected` };
  }
  return null;
}

export async function setDistributions(p: IProvisioning, person: IUserRef, projectId: string, disabled: readonly string[]): Promise<TDistributionsResult> {
  const project = await p.registry.byId(projectId);
  if (!project) return { ok: false, code: 'NO_SUCH_PROJECT', message: 'no such project' };
  if (!(await mayThere(p.registry, projectId, person, 'palettes.manage', await operationsOf(p, project)))) {
    return { ok: false, code: 'OWNER_ONLY', message: 'only somebody who manages the project\'s palettes connects distributions' };
  }
  const issue = distributionsIssue(p.distributions ? await p.distributions() : [], disabled);
  if (issue) return { ok: false, ...issue };
  if (!(await p.registry.setDisabledDistributions(projectId, disabled))) {
    return { ok: false, code: 'UNKNOWN_DISTRIBUTION', message: 'not distribution names' };
  }
  return { ok: true };
}

/**
 * Every object of the template's content, written into the project's. The template's references
 * to its own prefabs name the template's namespace; the copy names the new project's, and its
 * content config says which namespace is its own.
 */
async function seed(p: IProvisioning, template: IProjectRecord, project: IProjectRecord): Promise<void> {
  const from = p.contentOf(template);
  const to = p.contentOf(project);
  const keys = (await from.list('')).map((o) => o.key).filter(copied);
  const own = (text: string): string => text.replaceAll(`_ns_${template.namespace}_t_prefab_`, `_ns_${project.namespace}_t_prefab_`);
  for (let i = 0; i < keys.length; i += COPY_BATCH) {
    await Promise.all(keys.slice(i, i + COPY_BATCH).map(async (key) => {
      const res = await from.get(key);
      if (!res.ok) throw new Error(`read ${key}: ${res.status}`);
      let body = own(await res.text());
      if (key === CONFIG_KEY) body = JSON.stringify({ ...JSON.parse(body || '{}') as object, namespace: project.namespace });
      if (/^(pages\/[^/]+\/page|prefabs\/[^/]+\/prefab)\.json$/.test(key)) {
        // Seeding creates new resources in the new project's Common, not in a template scope.
        body = JSON.stringify({ ...JSON.parse(body) as object, scopeId: 'common', accessVersion: 1 });
      }
      const written = await to.put(key, body, { contentType: res.headers.get('content-type') ?? 'application/json; charset=utf-8' });
      if (!written.ok) throw new Error(`write ${key}: ${written.status}`);
    }));
  }
  if (!keys.includes(CONFIG_KEY)) {
    const written = await to.put(CONFIG_KEY, JSON.stringify({ namespace: project.namespace }), { contentType: 'application/json; charset=utf-8' });
    if (!written.ok) throw new Error(`write ${CONFIG_KEY}: ${written.status}`);
  }
}

export async function provision(p: IProvisioning, person: IUserRef, requested: string): Promise<TProvisionResult> {
  const subdomain = requested.trim().toLowerCase();
  const issue = subdomainIssue(subdomain);
  if (issue) return { ok: false, code: 'INVALID_SUBDOMAIN', message: issue };
  const owner: IUserRef = { id: person.id };

  // the person's own unfinished project under this address is resumed, not refused
  const candidate = (await p.registry.listFor(owner))
    .find((m) => m.project.subdomain === subdomain && m.project.status === 'provisioning');
  const resumeState = candidate ? await p.registry.roleState(candidate.project.id) : null;
  const mayResume = candidate && resumeState && new RolePolicy(candidate.project.id, resumeState.roles, resumeState.scopeIds, await operationsOf(p, candidate.project))
    .expand(resumeState.members.filter(({ userId }) => userId === person.id).map(({ roleId }) => ({ roleId })))
    .some((one) => one.permission === '*' && one.scopeId === '*');
  const unfinished = mayResume ? candidate : undefined;
  let project: IProjectRecord;
  if (unfinished) {
    project = unfinished.project;
  } else {
    const created = await p.registry.create({ subdomain, owner, newcomerLimit: p.newcomerLimit });
    if (!created.ok) return created;
    project = created.project;
  }

  const template = await p.registry.bySubdomain(p.templateSubdomain);
  if (!template) return { ok: false, code: 'TEMPLATE_MISSING', message: `there is no template project (${p.templateSubdomain})` };
  try {
    await seed(p, template, project);
  } catch (e) {
    return { ok: false, code: 'SEED_FAILED', message: `the project's content could not be written — try again (${String((e as Error).message ?? e)})` };
  }
  await p.registry.setStatus(project.id, 'active');
  return { ok: true, project: { ...project, status: 'active' } };
}

export type TRemoveResult
  = | { readonly ok: true }
  | {
    readonly ok: false;
    readonly code: 'NO_SUCH_PROJECT' | 'OWNER_ONLY' | 'CONFIRMATION_MISMATCH' | 'TEMPLATE_PROTECTED' | 'DEDICATED_PROJECT' | 'REMOVE_FAILED';
    readonly message: string;
  };

const REMOVE_BATCH = 16;

/** every object under a store's root gone, a few at a time; a key already gone is no failure */
async function emptied(store: IRemovableStore): Promise<number> {
  const keys = (await store.list('')).map((o) => o.key);
  for (let i = 0; i < keys.length; i += REMOVE_BATCH) {
    await Promise.all(keys.slice(i, i + REMOVE_BATCH).map(async (key) => {
      const res = await store.delete(key);
      if (!res.ok && res.status !== 404) throw new Error(`delete ${key}: ${res.status}`);
    }));
  }
  return keys.length;
}

/**
 * A project REMOVED by its owner, who names it again to say they mean it (`confirm` — its address
 * as they typed it). The template new projects are copied from is not removed, nor a dedicated
 * project — its own code and stores are the platform's to retire.
 */
export async function removeProject(p: IProvisioning, person: IUserRef, projectId: string, confirm: string): Promise<TRemoveResult> {
  const project = await p.registry.byId(projectId);
  if (!project) return { ok: false, code: 'NO_SUCH_PROJECT', message: 'no such project' };
  if (!(await mayThere(p.registry, projectId, person, 'site.remove', await operationsOf(p, project)))) {
    return { ok: false, code: 'OWNER_ONLY', message: 'only somebody who may remove the project removes it' };
  }
  if (confirm.trim().toLowerCase() !== project.subdomain) {
    return { ok: false, code: 'CONFIRMATION_MISMATCH', message: `type ${project.subdomain} to remove it` };
  }
  if (project.subdomain === p.templateSubdomain) {
    return { ok: false, code: 'TEMPLATE_PROTECTED', message: 'new projects are copied from this one' };
  }
  if (project.mode !== 'shared') {
    return { ok: false, code: 'DEDICATED_PROJECT', message: 'a dedicated project has code and stores of its own — the platform retires it' };
  }
  if (!p.removalOf) return { ok: false, code: 'REMOVE_FAILED', message: 'projects are not removed on this installation' };
  // the stores first: one not scoped to the project refuses before anything changed
  let stores: readonly IRemovableStore[];
  try {
    stores = p.removalOf(project);
  } catch (e) {
    return { ok: false, code: 'REMOVE_FAILED', message: String((e as Error).message ?? e) };
  }
  // the site stops answering at once; the rest may take a while, and may be resumed
  if (!p.deletion) return { ok: false, code: 'REMOVE_FAILED', message: 'Project deletion requires a private lifecycle admission.' };
  try {
    if (!await p.deletion.begin(projectId)) return { ok: false, code: 'REMOVE_FAILED', message: 'Retained project data or current authority prevents deletion.' };
  } catch {
    return { ok: false, code: 'REMOVE_FAILED', message: 'Project deletion authority is unavailable.' };
  }
  try {
    for (const store of stores) await emptied(store);
  } catch (e) {
    return { ok: false, code: 'REMOVE_FAILED', message: `the project's files could not all be removed — try again (${String((e as Error).message ?? e)})` };
  }
  await p.registry.remove(projectId);
  return { ok: true };
}

// THE STORES OF A PROJECT, made from the platform's store template — what the Worker reads them with,
// and what the cabinet's own code copies a new project's content with.

/** the template names no store a copy or a removal needs, or one not scoped to the project */
export class StoreTemplateError extends Error {}

/** what a template entry of a tile palette's store names — the palette's brand */
const PALETTE_PLACEHOLDER = '{palette}';

/** every string of the template with the project's placeholders filled in — and the palette's, for a palette's entry */
function fill(value: unknown, project: IProjectRecord, palette = ''): unknown {
  if (typeof value === 'string') return value.replaceAll('{projectId}', project.id).replaceAll('{contentPrefix}', project.storage.prefix).replaceAll(PALETTE_PLACEHOLDER, palette);
  if (Array.isArray(value)) return value.map((v) => fill(v, project, palette));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, project, palette)]));
  }
  return value;
}

const isPaletteEntry = (entry: unknown): boolean => JSON.stringify(entry).includes(PALETTE_PLACEHOLDER);

/**
 * The project's stores: the template made concrete for this record — its own entries first (the
 * platform's code among them: the primary tile host), then each palette the project takes tiles
 * from, a tile host of its own named by its brand. A palette taken as a SERVICE brings its public
 * code only — its blocks; its server runs at its publisher.
 */
export function providersFor(template: readonly unknown[], project: IProjectRecord): IStoreConnector[] {
  const own = (fill(template.filter((entry) => !isPaletteEntry(entry)), project) as { store?: unknown; connector?: { transport?: unknown; bucket?: unknown } }[])
    .map((entry) => (project.storage.bucket && entry.store === 'content' && entry.connector?.transport === 's3'
      ? { ...entry, connector: { ...entry.connector, bucket: project.storage.bucket } }
      : entry));
  const paletteEntries = template.filter(isPaletteEntry);
  const served = new Set(project.servedPalettes ?? []);
  const palettes = (project.palettes ?? []).flatMap((brand) => (fill(paletteEntries, project, brand) as Record<string, unknown>[])
    .filter((entry) => !served.has(brand) || entry.store === 'public-code')
    .map((entry) => ({ ...entry, source: brand })));
  return parseStoreConnectors([...own, ...palettes]);
}

/** the palettes a project takes tiles from as one word — a runner per word (a served one marked: its stores differ) */
export const palettesKeyOf = (project: IProjectRecord): string => {
  const served = new Set(project.servedPalettes ?? []);
  return (project.palettes ?? []).map((brand) => (served.has(brand) ? `${brand}@served` : brand)).join(',');
};

/** a project's content store as the platform reaches it — with the template's credentials */
export function contentStoreOf(template: readonly unknown[], project: IProjectRecord, fetchImpl?: typeof fetch): IContentStore {
  const handle = new StoreConnectors(providersFor(template, project), fetchImpl).pick('content', 'list', 'get', 'put');
  if (!handle) throw new StoreTemplateError('PLATFORM_PROVIDERS names no writable, listable content store');
  return handle;
}

/**
 * A project's stores a REMOVAL empties — its content and its media, every s3 store of those kinds
 * the template gives it. Each must be scoped to the project — its folder named by the project's
 * id — or the template is wrong and nothing is handed out: emptying a store is emptying everything
 * under its root, and a placeholder lost from the template would make that the whole bucket.
 */
export function removalStoresOf(template: readonly unknown[], project: IProjectRecord): IRemovableStore[] {
  const stores = providersFor(template, project)
    .filter((provider) => (provider.store === 'content' || provider.store === 'media') && provider.connector.transport === 's3');
  for (const provider of stores) {
    const prefix = (provider.connector as { prefix?: string }).prefix ?? '';
    if (!prefix.includes(project.id)) {
      throw new StoreTemplateError(`the store ${provider.name} is not scoped to the project (prefix "${prefix}") — it is not emptied`);
    }
  }
  return stores.map((provider) => new ConnectorHandle(provider));
}
