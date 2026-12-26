import { GENERATION_PATH } from '@mosetta/content/paths';
import { Errors } from '@mosetta/core';
import { parseStoreIndex } from '@mosetta/core/catalog';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import { ConnectorHandle, parseStoreConnectors, PRIMARY_TILE_HOST, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectDeletion, IProjectRecord, IProjectRegistry, TProjectMode, TProjectStatus } from '@mosetta/tenancy';
import { externalCodeProviders } from '../palettes/externalCodeStore';
import { HostPlatformError, HostPlatformUnavailableError } from '../errors';

/** The few operations a copy and a removal need of a content store. */
export interface IContentStore {
  list(prefix: string): Promise<readonly { key: string }[]>;
  get(key: string): Promise<Response>;
  put(key: string, body: string, meta: { contentType?: string }): Promise<Response>;
  delete(key: string): Promise<Response>;
}

/** What a removal needs of a project's store: what is there, and taking it away. */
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
  /** The content store of a project, as the platform reaches it (credentials included). */
  readonly contentOf: (project: IProjectRecord) => IContentStore;
  /** Project stores a removal empties (scoped to the project alone). */
  readonly removalOf?: (project: IProjectRecord) => readonly IRemovableStore[];
  /** The address of the project new ones are copied from. */
  readonly templateSubdomain: string;
  /** The domain shared projects live under (`mosetta.app`). */
  readonly projectsDomain: string;
  /** The platform's own domain (`mosetta.org`) — where dedicated projects live. */
  readonly platformDomain: string | null;
  /** The distributions the platform's code brings — what a project may connect; none known: []. */
  readonly distributions?: () => Promise<readonly IPlatformDistribution[]>;
  /** How many projects a person may own before anybody set a limit for them; absent — none. */
  readonly newcomerLimit?: number;
}

/** A distribution of the platform as a project's owner chooses it. */
export interface IPlatformDistribution {
  readonly namespace: string;
  readonly title: string;
  readonly description?: string;
  readonly iconUrl?: string;
  readonly coverUrl?: string;
  readonly source?: string;
  /** The one others are built on: always connected, no switch. */
  readonly base: boolean;
}

export type TProvisionResult
  = | { readonly ok: true; readonly project: IProjectRecord }
  | {
    readonly ok: false;
    readonly code: 'INVALID_SUBDOMAIN' | 'SUBDOMAIN_TAKEN' | 'LIMIT_REACHED' | 'TEMPLATE_MISSING' | 'SEED_FAILED';
    readonly message: string;
  };

/** What a person sees of one of their projects. */
export interface IProjectSummary {
  readonly id: string;
  readonly subdomain: string;
  /** The namespace of its own code — the default scope of its secrets. */
  readonly namespace: string;
  readonly host: string;
  readonly status: TProjectStatus;
  readonly mode: TProjectMode;
  /** The roles the person holds there, by name. */
  readonly roles: readonly string[];
  /** Where the pages are published when not at the site itself (a client's domain), else null. */
  readonly publicOrigin: string | null;
  /** The address of its own icon, else null — its mosaic stands in. */
  readonly icon: string | null;
  /** The distributions it disconnected, by namespace. */
  readonly disabledDistributions: readonly string[];
  /** The person may remove it (`site.remove`): a shared project, not the template. */
  readonly removable: boolean;
  /** The person sets its secrets (`secrets.manage`): a shared project (its host seals them). */
  readonly secrets: boolean;
}

export interface IAccountSummary {
  readonly id: string;
  readonly login: string;
  readonly limit: number;
  readonly owned: number;
  readonly projectsDomain: string;
  readonly projects: readonly IProjectSummary[];
  readonly distributions: readonly IPlatformDistribution[];
}

export type TDistributionsResult
  = | { readonly ok: true }
  | { readonly ok: false; readonly code: 'NO_SUCH_PROJECT' | 'OWNER_ONLY' | 'UNKNOWN_DISTRIBUTION' | 'BASE_DISTRIBUTION'; readonly message: string };

export type TRemoveResult
  = | { readonly ok: true }
  | {
    readonly ok: false;
    readonly code: 'NO_SUCH_PROJECT' | 'OWNER_ONLY' | 'CONFIRMATION_MISMATCH' | 'TEMPLATE_PROTECTED' | 'DEDICATED_PROJECT' | 'REMOVE_FAILED';
    readonly message: string;
  };

/** Raised when the platform store template omits a required store or is not scoped to the project. */
export class StoreTemplateError extends HostPlatformError {
  constructor(message: string) {
    super({
      appErrorType: 'STORE_TEMPLATE_ERROR',
      message,
      status: 500,
      exposure: 'internal',
    });
  }
}

const SUBDOMAIN_PLACEHOLDER = '{subdomain}';

/** Where a project is served: shared ones under the projects' domain, dedicated ones under the platform's. */
export function hostOf(project: IProjectRecord, p: Pick<IProvisioning, 'projectsDomain' | 'platformDomain'>): string {
  return project.mode === 'dedicated' && p.platformDomain ? `${project.subdomain}.${p.platformDomain}` : `${project.subdomain}.${p.projectsDomain}`;
}

/** A project's content as JSON documents — what its memory and its icon are kept as. */
export function contentDocuments(store: IContentStore): {
  read(path: string): Promise<unknown>;
  write(path: string, json: unknown): Promise<void>;
  delete(path: string): Promise<void>;
} {
  const settled = async (res: Response, what: string): Promise<void> => {
    await res.body?.cancel();
    if (!res.ok) throw new HostPlatformUnavailableError(`the content store refused ${what}: ${res.status}`);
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

/** Marks a project's live site as changed so cached page renders and site icons refresh. */
export async function markSiteChanged(store: IContentStore): Promise<void> {
  await contentDocuments(store).write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
}

/** Only an existing project with a host recovery door can disconnect its internal editor. */
export function platformDistributionsOf(rawIndex: unknown, base: string, context: 'setup' | 'installed' = 'setup'): IPlatformDistribution[] {
  const index = parseStoreIndex(rawIndex);
  if (!index) return [];
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  const file = (namespace: string, version: string, name: unknown): string | undefined => (
    typeof name === 'string' && name ? `${base}${namespace}@${version}/${name}` : undefined
  );
  const out: IPlatformDistribution[] = [];
  for (const [namespace, entry] of Object.entries(index.palettes)) {
    if (entry.internal === true && !(context === 'installed' && namespace === '@mosetta/editor')) continue;
    const optional = Object.fromEntries(Object.entries({
      description: text(entry.description),
      iconUrl: file(namespace, entry.latest, entry.icon),
      coverUrl: file(namespace, entry.latest, entry.cover),
      source: text(entry.source),
    }).filter(([, value]) => value !== undefined));
    out.push({
      namespace,
      title: text(entry.title) ?? namespace,
      base: entry.base === true,
      ...optional,
    });
  }
  return out;
}

/** What is wrong with turning these palettes off — one the platform has not, or the base one; null: nothing. */
export function distributionsIssue(
  known: readonly IPlatformDistribution[],
  disabled: readonly string[],
): { code: 'UNKNOWN_DISTRIBUTION' | 'BASE_DISTRIBUTION'; message: string } | null {
  for (const namespace of disabled) {
    const found = known.find((d) => d.namespace === namespace);
    if (!found) return { code: 'UNKNOWN_DISTRIBUTION', message: `the platform has no distribution ${namespace}` };
    if (found.base) return { code: 'BASE_DISTRIBUTION', message: `${namespace} is the one the others are built on — it stays connected` };
  }
  return null;
}

function fillTemplate(value: unknown, project: IProjectRecord, ownerSubdomain = project.subdomain): unknown {
  if (typeof value === 'string') {
    return value
      .replaceAll('{projectId}', project.id)
      .replaceAll('{contentPrefix}', project.storage.prefix)
      .replaceAll(SUBDOMAIN_PLACEHOLDER, ownerSubdomain);
  }
  if (Array.isArray(value)) return value.map((v) => fillTemplate(v, project, ownerSubdomain));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTemplate(v, project, ownerSubdomain)]));
  }
  return value;
}

const isPaletteEntry = (entry: unknown): boolean => JSON.stringify(entry).includes(SUBDOMAIN_PLACEHOLDER);

/** Concrete store connectors materialized from the platform template for a project. */
export function providersFor(
  template: readonly unknown[], project: IProjectRecord, externalOrigin?: string,
): IStoreConnector[] {
  const own = (fillTemplate(template.filter((entry) => !isPaletteEntry(entry)), project) as { store?: unknown; connector?: { transport?: unknown; bucket?: unknown } }[])
    .map((entry) => (project.storage.bucket && entry.store === 'content' && entry.connector?.transport === 's3'
      ? { ...entry, connector: { ...entry.connector, bucket: project.storage.bucket } }
      : entry));
  const paletteEntries = template.filter(isPaletteEntry);
  const served = new Set(project.servedPalettes ?? []);
  const byOwner = new Map<string, { readonly all: string[]; readonly local: string[] }>();
  for (const brand of project.palettes ?? []) {
    const owner = project.paletteOwners?.[brand] ?? project.subdomain;
    // The operator project owns the primary store, and 'host' is reserved for PRIMARY_TILE_HOST.
    // Never mount a secondary source under either so it cannot collide with the primary tile host.
    if ((owner === 'platform' && brand === '@mosetta/platform') || owner === PRIMARY_TILE_HOST) continue;
    const bucket = byOwner.get(owner) ?? { all: [], local: [] };
    if (!bucket.all.includes(brand)) bucket.all.push(brand);
    if (!served.has(brand) && !bucket.local.includes(brand)) bucket.local.push(brand);
    byOwner.set(owner, bucket);
  }
  const palettes = [...byOwner.entries()].flatMap(([owner, group]) => (fillTemplate(paletteEntries, project, owner) as Record<string, unknown>[])
    .filter((entry) => group.local.length > 0 || entry.store === 'public-code')
    .map((entry) => ({
      ...entry,
      source: owner,
      palettes: entry.store === 'private-code' ? group.local : group.all,
    })));
  const externalHosts = externalOrigin ? externalCodeProviders(project, externalOrigin) : [];
  return parseStoreConnectors([...own, ...palettes, ...externalHosts]);
}

/** The palettes a project takes tiles from as one cache key (owner, served, and external URL hosts marked). */
export const palettesKeyOf = (project: IProjectRecord): string => {
  const served = new Set(project.servedPalettes ?? []);
  const own = (project.palettes ?? []).map((brand) => {
    const owner = project.paletteOwners?.[brand];
    const ownerTag = owner && owner !== project.subdomain ? `@${owner}` : '';
    return `${brand}${ownerTag}${served.has(brand) ? '@served' : ''}`;
  });
  const ext = (project.externalTileHosts ?? [])
    .filter((host) => host.enabled && host.pin)
    .map((host) => `ext/${host.id}/${host.pin!.integrity}${host.allowServerActions ? '@srv' : ''}`);
  const disabledExt = (project.disabledExtensions ?? [])
    .map((entry) => `off:${entry.source ?? ''}/${entry.palette}/${entry.kind}/${entry.name}`);
  return [...own, ...ext, ...disabledExt].join(',');
};

/** A project's content store as the platform reaches it — with the template's credentials. */
export function contentStoreOf(template: readonly unknown[], project: IProjectRecord, fetchImpl?: typeof fetch): IContentStore {
  const handle = new StoreConnectors(providersFor(template, project), fetchImpl).pick('content', 'list', 'get', 'put');
  if (!handle) throw new StoreTemplateError('PLATFORM_PROVIDERS names no writable, listable content store');
  return handle;
}

/** Project stores a removal empties (content, media, and own writable code stores), each verified scoped to the project. */
export function removalStoresOf(template: readonly unknown[], project: IProjectRecord): IRemovableStore[] {
  const stores = providersFor(template, project)
    .filter((provider) => {
      if (provider.connector.transport !== 's3') return false;
      if (provider.store === 'content' || provider.store === 'media') return true;
      return (provider.store === 'public-code' || provider.store === 'private-code')
        && provider.intent === 'read-write'
        && provider.source === project.subdomain;
    });
  for (const provider of stores) {
    const prefix = (provider.connector as { prefix?: string }).prefix ?? '';
    const isCode = provider.store === 'public-code' || provider.store === 'private-code';
    const scoped = isCode ? prefix.includes(`projects/${project.subdomain}/`) : prefix.includes(project.id);
    if (!scoped) {
      throw new StoreTemplateError(`the store ${provider.name} is not scoped to the project (prefix "${prefix}") — it is not emptied`);
    }
  }
  return stores.map((provider) => new ConnectorHandle(provider));
}

export const errorTextOf = (error: unknown): string => Errors.toError(error).message;
