import { compareVersions } from '@mosetta/content/versions';
import { parseReleaseManifest, parseStoreIndex, releaseManifestKeyOf, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { parseTileId } from '@mosetta/core/naming';
import { IdentityError } from '@mosetta/identity';
import { parseStoreConnectors, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord, IProjectRegistry } from '@mosetta/tenancy';
import { Errors } from '@mosetta/core';
import type { TCodeIoOperation } from '../authorities/codeIo';
import { HostPlatformError } from '../errors';
import type { IForgeProxyOptions } from '../palettes/forgeProxy';
import type { ISourceStore } from '../palettes/paletteSources';
import type { IApiIdentity } from './apiAccess';
import type { TMatchedProjectPaletteRoute } from './apiProjectPalettes';
import type { IPaletteServerVersionsHere } from './paletteServerVersionsHttp';

/** Header naming the target project (namespace or subdomain) when publishing a multi-brand palette. */
export const PROJECT_HEADER = 'x-mosetta-project';
/** Header carrying the palette's local GUID for verification and resync. */
export const PALETTE_ID_HEADER = 'x-mosetta-palette-id';
/** The key of PUBLISH_TARGETS that is no target but the template of every tile palette's stores. */
export const PALETTES_KEY = 'palettes';

const TARGET_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SUBDOMAIN_PLACEHOLDER = '{subdomain}';
const MODULES_TTL_MS = 30_000;

/** A store pair the API may publish into, and who may make it publish there. */
export interface IPublishTarget {
  readonly name: string;
  /** The brand of the tile palette this target is; absent — one of the platform's own. */
  readonly palette?: string;
  /** The owning project's namespace when the palette's brand differs from it (or explicitly named). */
  readonly project?: string;
  /** Public-code and private-code, write keys included — granted to the API's actions as `<target>:<store>`. */
  readonly providers: readonly IStoreConnector[];
  /** A build from a tree with uncommitted changes is refused. */
  readonly requireClean: boolean;
}

/** Raised when PUBLISH_TARGETS or palette store templates are malformed. */
export class ApiConfigError extends HostPlatformError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'API_CONFIG_ERROR',
      message,
      status: 500,
      exposure: 'internal',
      parentError,
    });
  }
}

export type TEnsurePaletteOutcome
  = | boolean
  | { readonly ok: true; readonly paletteId?: string; readonly synced?: boolean }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** What serving the API needs — the runner as a plain fetch, so the routing stands on its own. */
export interface IApiHost {
  readonly identity: IApiIdentity;
  readonly registry: IProjectRegistry | null;
  readonly cabinetProjectId: string | null;
  /** Configured operation checked on the cabinet project for operator targets and modules. */
  readonly operatorPermission?: string | null;
  readonly targets: ReadonlyMap<string, IPublishTarget>;
  fullIdOf(module: string): Promise<string | null>;
  retryPalette?(input: { target: IPublishTarget; request: Request; action: 'plan' | 'push'; projectId: string }): Promise<Response | null>;
  captureTarget(target: IPublishTarget, permission: 'code.edit' | 'code.release'): Promise<void>;
  /** Grants the stores this request's action alone needs (a palette's); absent — the host's own. */
  run(request: Request, code?: { readonly target: IPublishTarget; readonly action: 'plan' | 'push' | 'draft' | 'drafts' }): Promise<Response>;
  /** The tile palette `brand` as a target, or null where no project owns or may claim it. */
  paletteTarget?: ((brand: string, project?: string) => Promise<IPublishTarget | null>) | null;
  /** Ensures the palette is created and attached to its project's site before a release goes into it. */
  ensurePalette?: ((brand: string, permission: 'code.edit' | 'code.release', options?: { readonly project?: string; readonly paletteId?: string; readonly draft?: true }) => Promise<TEnsurePaletteOutcome>) | null;
  /** Where a palette's sources are kept (its private code store); absent — no sources here. */
  sourcesOf?: ((target: IPublishTarget, operation: TCodeIoOperation) => Promise<ISourceStore & { finish(): Promise<void>; abandon(): Promise<void> }>) | null;
  /** The files a new palette of `brand` starts with; null — none can be made now. */
  templateOf?: ((brand: string) => Promise<Record<string, string> | null>) | null;
  /** A build in the named build container; absent — nothing is built here. */
  build?: ((...args: [name: string, request: Request, permission: 'code.edit' | 'code.release', project?: string]) => Promise<Response>) | null;
  /** The ids the target's catalog already holds — what a build into it need not build again. */
  releasedOf?: ((target: IPublishTarget) => Promise<readonly string[]>) | null;
  /** A link to the palette's site with draft blocks — signed for the site as `request`'s caller. */
  lookLink?: ((...args: [brand: string, override: string, request: Request, project?: string]) => Promise<string | null>) | null;
  /** Optional cache/registry/fetch overrides for browser forge npm proxy, framework bundle, and lock resolver. */
  readonly forge?: IForgeProxyOptions | null;
  /** Optional direct server-versions port for `/v1/projects/:id/palettes/:pkg/...` routes. */
  readonly projectServerVersions?: ((project: IProjectRecord) => IPaletteServerVersionsHere) | null;
  /** Optional platform-forwarded handler for `/v1/projects/:id/palettes/:pkg/...` routes. */
  readonly forwardProjectServerVersions?: ((input: {
    readonly project: IProjectRecord;
    readonly route: TMatchedProjectPaletteRoute;
    readonly request: Request;
  }) => Promise<Response>) | null;
}

/** Log only known phases when protected publishing cannot reach its prerequisites. */
export async function codePublishPhase<T>(phase: string, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await run();
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'IDENTITY_UNAVAILABLE') {
      const stack = error.stack ?? '';
      const cause = /PublicAccessKeysCache|IdentityCallerProfiles|IdentityProfiles|CurrentProjectAccessCache|IdentityRpcTransport|MaterializedProjectAuthorization|FixedCredentialProjectAuthority|RootSourcePolicies|SqlProjectIo/.exec(stack)?.[0];
      console.warn('[mosetta] Code publish unavailable', { phase, cause: cause ?? 'UNKNOWN', elapsedMs: Date.now() - started });
    }
    throw error;
  }
}

/** A palette's target name — the address part after /v1/code/ or /v1/builds/. */
export const paletteTargetName = (brand: string): string => `${PALETTES_KEY}/${brand}`;

/** The two writable stores of a target, named for the actions as `<target>:<store>`. */
function storePair(name: string, providers: readonly IStoreConnector[]): IStoreConnector[] {
  const pick = (store: 'public-code' | 'private-code'): IStoreConnector => {
    const found = providers.filter((p) => p.store === store && p.intent === 'read-write' && p.connector.transport === 's3');
    if (found.length !== 1) throw new ApiConfigError(`publish target "${name}": one writable s3 ${store} provider is needed, ${found.length} given`);
    return { ...found[0], name: `${name}:${store}` };
  };
  return [pick('public-code'), pick('private-code')];
}

/** Every string of a template with the owning project's subdomain in place of `{subdomain}`. */
function withSubdomain(value: unknown, subdomain: string): unknown {
  if (typeof value === 'string') return value.replaceAll(SUBDOMAIN_PLACEHOLDER, subdomain);
  if (Array.isArray(value)) return value.map((v) => withSubdomain(v, subdomain));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withSubdomain(v, subdomain)]));
  return value;
}

/**
 * The template of a project's code stores, from PUBLISH_TARGETS' `palettes` — `{ "providers":
 * [public-code, private-code] }` whose strings name `{subdomain}` — or null where it has none.
 */
export function parsePaletteTemplate(raw: string | undefined): readonly unknown[] | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // fallback: parsePublishTargets reports malformed PUBLISH_TARGETS JSON
    return null;
  }
  const providers = (value as Record<string, { providers?: unknown } | undefined> | null)?.[PALETTES_KEY]?.providers;
  if (providers === undefined) return null;
  if (!Array.isArray(providers) || !JSON.stringify(providers).includes(SUBDOMAIN_PLACEHOLDER)) {
    throw new ApiConfigError(`PUBLISH_TARGETS.${PALETTES_KEY}: providers whose strings name ${SUBDOMAIN_PLACEHOLDER} are needed`);
  }
  storePair(paletteTargetName('probe'), parseStoreConnectors(withSubdomain(providers, 'probe')));
  return providers as unknown[];
}

/** A palette store pair pointing at its owning project's `projects/{subdomain}/` box. */
export function paletteTarget(template: readonly unknown[], brand: string, ownerSubdomain?: string): IPublishTarget {
  const name = paletteTargetName(brand);
  const subdomain = ownerSubdomain ?? brand;
  return {
    name,
    palette: brand,
    ...(ownerSubdomain ? { project: ownerSubdomain } : {}),
    providers: storePair(name, parseStoreConnectors(withSubdomain(template, subdomain))),
    requireClean: false,
  };
}

/**
 * The publish targets from their secret — `{ "<name>": { "providers": [public-code, private-code],
 * "requireClean": true } }` — loud when one is malformed.
 */
export function parsePublishTargets(raw: string | undefined): Map<string, IPublishTarget> {
  const targets = new Map<string, IPublishTarget>();
  if (!raw) return targets;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const err = Errors.toError(error);
    throw new ApiConfigError(`PUBLISH_TARGETS is not JSON: ${err.message}`, err);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiConfigError('PUBLISH_TARGETS is not an object of targets');
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (name === PALETTES_KEY) continue;
    if (!TARGET_NAME_RE.test(name)) throw new ApiConfigError(`publish target "${name}": not a name (a-z, 0-9, -)`);
    const described = entry as { providers?: unknown; requireClean?: unknown } | null;
    const providers = storePair(name, parseStoreConnectors(described?.providers));
    targets.set(name, { name, providers, requireClean: described?.requireClean === true });
  }
  return targets;
}

interface IModuleCatalogEntry {
  readonly id: string;
  readonly reference?: { readonly namespace?: string; readonly type?: string; readonly name?: string; readonly version?: string };
}

/**
 * The API's server modules at their latest — read from the API's own private catalog, kept for
 * half a minute so an operator release answers at its newest version shortly after publish.
 */
export class ApiModules {
  private kept: { at: number; latest: Map<string, string> } | null = null;

  constructor(
    private readonly registry: readonly IStoreConnector[],
    private readonly namespace: string,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async fullIdOf(module: string): Promise<string | null> {
    if (!this.kept || Date.now() - this.kept.at > MODULES_TTL_MS) {
      const refreshed = await this.loadLatestCatalog();
      if (!refreshed) return null;
      this.kept = { at: Date.now(), latest: refreshed };
    }
    return this.kept.latest.get(module) ?? null;
  }

  private async loadLatestCatalog(): Promise<Map<string, string> | null> {
    const handle = new StoreConnectors(this.registry, this.fetchImpl).pick('private-code', 'get');
    if (!handle) return null;
    const indexRes = await handle.get(STORE_INDEX_KEY);
    if (!indexRes.ok) {
      await indexRes.body?.cancel();
      return null;
    }
    const index = parseStoreIndex(await indexRes.json());
    const latest = index?.palettes[this.namespace]?.latest;
    if (!latest) return new Map();
    const mRes = await handle.get(releaseManifestKeyOf(this.namespace, latest));
    if (!mRes.ok) {
      await mRes.body?.cancel();
      return null;
    }
    const manifest = parseReleaseManifest<IModuleCatalogEntry>(await mRes.json());
    return this.indexCatalog(manifest?.entities ?? []);
  }

  private catalogEntryOf(entity: IModuleCatalogEntry): { readonly name: string; readonly version: string } | null {
    const ref = entity.reference;
    if (ref?.namespace === this.namespace && ref.type === 'server' && ref.name && ref.version) {
      return { name: ref.name, version: ref.version };
    }
    const parsed = entity.id ? parseTileId(entity.id) : null;
    if (parsed && parsed.pkg === this.namespace && parsed.facet === 'server' && parsed.version !== 'live') {
      return { name: parsed.tile, version: parsed.version };
    }
    return null;
  }

  private indexCatalog(entities: readonly IModuleCatalogEntry[]): Map<string, string> {
    const latest = new Map<string, { id: string; version: string }>();
    for (const entity of entities) {
      if (!entity.id) continue;
      const entry = this.catalogEntryOf(entity);
      if (!entry) continue;
      const held = latest.get(entry.name);
      if (!held || compareVersions(entry.version, held.version) > 0) latest.set(entry.name, { id: entity.id, version: entry.version });
    }
    return new Map([...latest].map(([name, held]) => [name, held.id]));
  }
}
