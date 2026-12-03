import { compareVersions } from '@mosetta/content/versions';
import { GENERATION_PATH } from '@mosetta/content/paths';
import { Errors } from '@mosetta/core';
import { parseBlueprintRef } from '@mosetta/core/naming';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import { ConnectorHandle, parseStoreConnectors, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectDeletion, IProjectRecord, IProjectRegistry, TProjectMode, TProjectStatus } from '@mosetta/tenancy';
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

const PALETTE_PLACEHOLDER = '{palette}';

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

interface IDistributionCatalogEntry {
  readonly id?: unknown;
  readonly internal?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly icon?: unknown;
  readonly cover?: unknown;
  readonly source?: unknown;
  readonly base?: unknown;
  readonly reference?: { readonly type?: unknown; readonly namespace?: unknown; readonly version?: unknown };
}

/** The catalog's distribution entities as an owner chooses them — the editor's own left out. */
export function platformDistributionsOf(catalog: unknown, base: string): IPlatformDistribution[] {
  if (!Array.isArray(catalog)) return [];
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  const file = (id: string, name: unknown): string | undefined => {
    if (typeof name !== 'string' || !name) return undefined;
    const parsed = parseBlueprintRef(id);
    if (!parsed) return `${base}${id}/${name}`;
    return parsed.facet === 'distribution'
      ? `${base}${parsed.pkg}@${parsed.version}/${name}`
      : `${base}${parsed.pkg}@${parsed.version}/${parsed.tile}/${name}`;
  };
  const newest = new Map<string, IDistributionCatalogEntry>();
  for (const entry of catalog as IDistributionCatalogEntry[]) {
    if (entry?.reference?.type !== 'distribution' || entry.internal === true || typeof entry.id !== 'string' || typeof entry.reference.namespace !== 'string') continue;
    const held = newest.get(entry.reference.namespace);
    const versionOf = (e: IDistributionCatalogEntry): string => (typeof e.reference?.version === 'string' ? e.reference.version : '0');
    if (!held || compareVersions(versionOf(entry), versionOf(held)) > 0) newest.set(entry.reference.namespace, entry);
  }
  return [...newest.values()].flatMap((entry) => {
    if (typeof entry.id !== 'string' || typeof entry.reference?.namespace !== 'string') return [];
    const optional = Object.fromEntries(Object.entries({
      description: text(entry.description),
      iconUrl: file(entry.id, entry.icon),
      coverUrl: file(entry.id, entry.cover),
      source: text(entry.source),
    }).filter(([, value]) => value !== undefined));
    return [{ namespace: entry.reference.namespace, title: text(entry.title) ?? entry.reference.namespace, base: entry.base === true, ...optional }];
  });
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

function fillTemplate(value: unknown, project: IProjectRecord, palette = ''): unknown {
  if (typeof value === 'string') return value.replaceAll('{projectId}', project.id).replaceAll('{contentPrefix}', project.storage.prefix).replaceAll(PALETTE_PLACEHOLDER, palette);
  if (Array.isArray(value)) return value.map((v) => fillTemplate(v, project, palette));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTemplate(v, project, palette)]));
  }
  return value;
}

const isPaletteEntry = (entry: unknown): boolean => JSON.stringify(entry).includes(PALETTE_PLACEHOLDER);

/** Concrete store connectors materialized from the platform template for a project. */
export function providersFor(template: readonly unknown[], project: IProjectRecord): IStoreConnector[] {
  const own = (fillTemplate(template.filter((entry) => !isPaletteEntry(entry)), project) as { store?: unknown; connector?: { transport?: unknown; bucket?: unknown } }[])
    .map((entry) => (project.storage.bucket && entry.store === 'content' && entry.connector?.transport === 's3'
      ? { ...entry, connector: { ...entry.connector, bucket: project.storage.bucket } }
      : entry));
  const paletteEntries = template.filter(isPaletteEntry);
  const served = new Set(project.servedPalettes ?? []);
  const palettes = (project.palettes ?? []).flatMap((brand) => (fillTemplate(paletteEntries, project, brand) as Record<string, unknown>[])
    .filter((entry) => !served.has(brand) || entry.store === 'public-code')
    .map((entry) => ({ ...entry, source: brand })));
  const externalHosts = (project.externalTileHosts ?? [])
    .filter((host) => host.enabled)
    .flatMap((host) => {
      const source = `ext/${host.id}`;
      const entries: Record<string, unknown>[] = [
        { name: `${host.id}-public`, store: 'public-code', intent: 'read', connector: { transport: 'web', url: host.url }, source },
      ];
      if (host.allowServerActions) {
        entries.push({ name: `${host.id}-private`, store: 'private-code', intent: 'read', connector: { transport: 'web', url: host.url }, source });
      }
      return entries;
    });
  return parseStoreConnectors([...own, ...palettes, ...externalHosts]);
}

/** The palettes a project takes tiles from as one cache key (served & external URL hosts marked). */
export const palettesKeyOf = (project: IProjectRecord): string => {
  const served = new Set(project.servedPalettes ?? []);
  const own = (project.palettes ?? []).map((brand) => (served.has(brand) ? `${brand}@served` : brand));
  const ext = (project.externalTileHosts ?? [])
    .filter((host) => host.enabled)
    .map((host) => `ext/${host.id}${host.allowServerActions ? '@srv' : ''}`);
  return [...own, ...ext].join(',');
};

/** A project's content store as the platform reaches it — with the template's credentials. */
export function contentStoreOf(template: readonly unknown[], project: IProjectRecord, fetchImpl?: typeof fetch): IContentStore {
  const handle = new StoreConnectors(providersFor(template, project), fetchImpl).pick('content', 'list', 'get', 'put');
  if (!handle) throw new StoreTemplateError('PLATFORM_PROVIDERS names no writable, listable content store');
  return handle;
}

/** Project stores a removal empties (content and media), each verified to be scoped to the project. */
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

export const errorTextOf = (error: unknown): string => Errors.toError(error).message;
