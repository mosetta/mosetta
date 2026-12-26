import { Errors } from '@mosetta/core';
import { parseTileId } from '@mosetta/runtime/naming';
import type { ILineInstruction, IArtifactRef, IRouterStores } from '@mosetta/router/core';
import { versionedUrl } from '@mosetta/runtime/resolver';
import type { ICallerFetch } from '@mosetta/server-action/core';
import { actionGrantIndexOf, effectiveMode, PRIMARY_TILE_HOST, StoreConnectors, registryIndexOf } from '@mosetta/stores';
import type { ICapabilityGrant, IStoreConnector, TCapabilityGrant } from '@mosetta/stores';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { jsonErrorResponse, readCapped, sriOf, textResponse, toBase64, withSlash } from '../internal/httpHelpers';
import type { IMaterializedStoreAsset } from '../storeBoundary';
import type { IPrivateCaller, IRedirectPolicyEnv } from '../types';
import { engineOf, isLiveSite, isSiteIsolate, modeOfIsolate } from './boundaryHeaders';

export { DISABLED_DISTRIBUTIONS_HEADER } from '../siteComposition';
export {
  ARTIFACT_LRU,
  ARTIFACT_STORE_CONTROL,
  asDescriptor,
  asServed,
  BLOCK_WORD_MAX,
  CACHE_STORE_CONTROL,
  CACHEABLE_ID_RE,
  COMPAT_DATE,
  COMPAT_FLAGS,
  COMPOSE_WAIT_MS,
  EMPTY_FTD,
  engineOf,
  handOverRecord,
  iconTagOf,
  inwardHeaders,
  isEngineId,
  isEntityId,
  isLiveSite,
  isSiteIsolate,
  MATCHED_PAGE_HEADER,
  MATCHED_ROUTE_HEADER,
  modeOfIsolate,
  outward,
  PRIVATE_PAGE_HEADER,
  privateDescriptorPathOf,
  PROVIDER_HEADER,
  RECOMPOSE_REFS_MAX,
  RECOMPOSE_REFS_MAX_BYTES,
  RENDER_CONTROL_HEADER,
  shortTag,
  siteOf,
} from './boundaryHeaders';
export type { IPrivateDescriptor } from './boundaryHeaders';
export { readCapped, sriOf, toBase64, withSlash };

export function text(status: number, body: string): Response {
  return textResponse(status, body);
}

export function errorJson(status: number, error: Record<string, unknown>): Response {
  return jsonErrorResponse(status, error);
}

export function msg(error: unknown): string {
  return Errors.toError(error).message;
}

/** A located artifact: its address (the cache key) and the way to read it. */
export interface ILocated {
  readonly asset?: Omit<IMaterializedStoreAsset, 'integrity'>;
  readonly url: string;
  read(): Promise<Response>;
  /** what the bytes must hash to (the catalog's integrity), when known */
  readonly integrity?: string;
}

/** Resolves store-qualified artifact refs against the runner's registered store connectors. */
export class StoreResolver {
  private readonly manager: StoreConnectors;

  private readonly stores: IRouterStores;

  private readonly fetchImpl: typeof fetch;

  private readonly host: string;

  constructor(
    ...args: [manager: StoreConnectors, stores: IRouterStores, fetchImpl: typeof fetch, host?: string]
  ) {
    const [manager, stores, fetchImpl, host = PRIMARY_TILE_HOST] = args;
    this.manager = manager;
    this.stores = stores;
    this.fetchImpl = fetchImpl;
    this.host = host;
  }

  locate(ref: IArtifactRef): ILocated | null {
    const source = ref.provider ?? this.host;
    switch (ref.store) {
      case 'provider-public': return this.viaHandle(source, 'public-code', ref);
      case 'provider-private': return this.viaHandle(source, 'private-code', ref);
      case 'content-public': return { url: this.stores.content.publicBase + ref.path, read: () => this.fetchImpl(this.stores.content.publicBase + ref.path) };
      case 'content-private': return { url: this.stores.content.privateBase + ref.path, read: () => this.fetchImpl(this.stores.content.privateBase + ref.path) };
      default: return null;
    }
  }

  private viaHandle(source: string, store: 'public-code' | 'private-code', ref: IArtifactRef): ILocated | null {
    const handle = this.manager.pickIn(source, store, 'get');
    if (!handle) return null;
    const asset = { providerKey: source, store, key: ref.path, sourceUrl: handle.urlFor(ref.path) };
    const integrity = ref.integrity ? { integrity: ref.integrity } : {};
    if (ref.integrity && handle.provider.connector.transport === 'web') {
      const url = versionedUrl(handle.urlFor(ref.path), ref.integrity);
      return { url, asset, read: () => this.fetchImpl(url), ...integrity };
    }
    return { url: handle.urlFor(ref.path), asset, read: () => handle.get(ref.path), ...integrity };
  }
}

/** Options for computing granted capability bindings for an isolate invocation. */
export interface IGrantedEnvOptions {
  readonly iso: ILineInstruction;
  readonly registry: readonly IStoreConnector[];
  readonly grant: TCapabilityGrant;
  readonly actionGrants?: readonly IStoreConnector[];
}

/** Builds an isolate's invocation store capability bindings from its instruction data. */
export function grantedEnv(options: IGrantedEnvOptions): Record<string, unknown> {
  const { iso, registry, grant, actionGrants = [] } = options;
  const data: Record<string, unknown> = { ...(iso.data ?? {}) };
  const mode = modeOfIsolate(iso);
  const grantable = mode === 'read-write' ? actionGrants : [];
  const published = isLiveSite(iso);
  const bindings: Record<string, unknown> = {};
  const bind = (entry: unknown): unknown => {
    const connector = (entry as { connector?: { transport?: unknown; binding?: unknown } } | null)?.connector;
    if (connector?.transport !== 'capability' || typeof connector.binding !== 'string') return entry;
    const index = registryIndexOf(connector.binding);
    const grantIndex = actionGrantIndexOf(connector.binding);
    const provider = index !== null ? registry[index] : grantIndex !== null ? grantable[grantIndex] : undefined;
    if (!provider) return entry;
    const granted = effectiveMode(provider, mode);
    bindings[connector.binding] ??= grant({ provider, mode: granted, ...(published ? { published: true } : {}) });
    return { ...(entry as object), intent: granted };
  };
  if (Array.isArray(data.PROVIDERS)) data.PROVIDERS = data.PROVIDERS.map(bind);
  if (data.CONTENT_PROVIDER !== undefined) data.CONTENT_PROVIDER = bind(data.CONTENT_PROVIDER);
  return { ...data, ...bindings };
}

/** The host's grant of the project's secrets to one server module (server actions only). */
export type TSecretsGrant = (module: { readonly namespace: string; readonly name: string }) => unknown;

/** The host's grant of the project's database to a server action's isolate. */
export type TDatabaseGrant = () => unknown;

/** The host's project-isolated telemetry grant for server-action and SSR isolates. */
export type TTelemetryGrant = (tile: {
  readonly brand?: string;
  readonly name?: string;
  readonly version?: string;
  readonly side?: string;
}) => { emit(events: readonly ITelemetryEvent[]): Promise<void> | void } | null;

/** A store's view follows the trusted isolate kind, independently of its configured write mode. */
export type TStoreView = 'action' | 'public' | 'preview';

/** The effective inward request, after public rendering has discarded authenticated identity. */
export type TRequestStoreGrant = ((...args: [grant: ICapabilityGrant, request: Request, view: TStoreView, assets?: readonly IMaterializedStoreAsset[]]) => unknown) & { readonly viewKey?: string | null };

/** What the host grants isolates: stores, secrets, database, and caller-bound ports. */
export interface IGrants {
  readonly onWorkerDecision?: (reason: string) => void;
  readonly viewKey?: string | null;
  readonly store: TRequestStoreGrant;
  readonly secrets: TSecretsGrant | null;
  readonly database: TDatabaseGrant | null;
  readonly telemetry?: TTelemetryGrant | null;
  readonly actions: readonly IStoreConnector[];
  readonly actionsKey: string | null;
  readonly outbound: unknown;
  readonly callerOutbound: ICallerFetch | null;
  readonly personal?: ICallerFetch | null;
  readonly platform?: ICallerFetch | null;
  readonly code?: ICallerFetch | null;
  readonly redirectPolicy?: IRedirectPolicyEnv | null;
  readonly privateIdentity?: (() => Promise<IPrivateCaller | null>) | null;
  readonly privateCaller?: IPrivateCaller | null;
}

/** The secrets capability of a server action's isolate — none for any other isolate. */
export function secretsEnv(iso: ILineInstruction, secrets: TSecretsGrant | null): Record<string, unknown> {
  if (!secrets || !iso.cacheId.startsWith('sa:')) return {};
  const parsed = parseTileId(iso.cacheId.slice('sa:'.length));
  return parsed && parsed.facet === 'server' && parsed.version !== 'live'
    ? { SECRETS: secrets({ namespace: parsed.pkg, name: parsed.tile }) }
    : {};
}

/** The database capability of a server action's isolate — none for any other isolate. */
export function databaseEnv(iso: ILineInstruction, database: TDatabaseGrant | null): Record<string, unknown> {
  return database && iso.cacheId.startsWith('sa:') ? { DATABASE: database() } : {};
}

/** Project-scoped telemetry capability for external ServerAction and SSR site isolates. */
export function telemetryEnv(iso: ILineInstruction, telemetry: TTelemetryGrant | null | undefined): Record<string, unknown> {
  if (!telemetry) return {};
  if (iso.cacheId.startsWith('sa:')) {
    const parsed = parseTileId(iso.cacheId.slice('sa:'.length));
    const binding = telemetry(parsed
      ? { brand: parsed.pkg, name: parsed.tile, version: parsed.version, side: 'server' }
      : { side: 'server' });
    return binding ? { TELEMETRY: binding } : {};
  }
  if (isSiteIsolate(iso)) {
    const parsed = parseTileId(engineOf(iso.cacheId));
    const binding = telemetry(parsed
      ? { brand: parsed.pkg, name: parsed.tile, version: parsed.version, side: 'ssr' }
      : { side: 'ssr' });
    return binding ? { TELEMETRY: binding } : {};
  }
  return {};
}

/** Per-invocation redirect policy and optional private caller bindings for site SSR isolates. */
export function sitePolicyEnv(iso: ILineInstruction, grants: IGrants): Record<string, unknown> {
  if (!isSiteIsolate(iso)) return {};
  return {
    ...(grants.redirectPolicy ? { REDIRECT_POLICY: grants.redirectPolicy } : {}),
    ...(grants.privateCaller !== undefined ? { PRIVATE_CALLER: grants.privateCaller } : {}),
  };
}

/** Resolves lazy private caller identity only when rendering a private site isolate. */
export async function resolvePrivateGrants(iso: ILineInstruction, isPrivate: boolean, grants: IGrants): Promise<IGrants> {
  if (!isSiteIsolate(iso) || !isPrivate || !grants.privateIdentity) return grants;
  return { ...grants, privateCaller: await grants.privateIdentity() };
}

/** Builds per-request `IGrants` from `FactoryGate.fetch()` arguments. */
export function buildRequestGrants(options: {
  readonly defaultStoreGrant: TRequestStoreGrant;
  readonly defaultActions: readonly IStoreConnector[];
  readonly telemetryGrant: TTelemetryGrant | null;
  readonly onWorkerDecision?: (reason: string) => void;
  readonly env?: { readonly redirectPolicy?: IRedirectPolicyEnv | null; readonly privateIdentity?: (() => Promise<IPrivateCaller | null>) | null };
  readonly grant?: TRequestStoreGrant;
  readonly secrets?: TSecretsGrant;
  readonly actionGrants?: readonly IStoreConnector[];
  readonly outbound?: unknown;
  readonly database?: TDatabaseGrant;
}): IGrants {
  const { env, grant, secrets, actionGrants, outbound, database } = options;
  return {
    viewKey: grant?.viewKey ?? null,
    store: grant ?? options.defaultStoreGrant,
    secrets: secrets ?? null,
    database: database ?? null,
    telemetry: options.telemetryGrant,
    onWorkerDecision: options.onWorkerDecision,
    actions: actionGrants ?? options.defaultActions,
    actionsKey: actionGrants ? actionGrants.map((g) => g.name).sort().join(',') : null,
    outbound: outbound ?? null,
    callerOutbound: null,
    redirectPolicy: env?.redirectPolicy ?? null,
    privateIdentity: env?.privateIdentity ?? null,
  };
}
