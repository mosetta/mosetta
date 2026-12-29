import type { IPaletteService } from '../host/paletteService';
// Portable host configuration and shared path/service contracts (tenancy-free, AI-SDK-free).
import { MEDIA_COMPLETE_PATH, MEDIA_LIST_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH, MEDIA_UPLOAD_PATH, parseMediaReference } from '@mosetta/content/media';
import type { IDisabledExtension } from '@mosetta/core/internal';
import type { ITranslator } from '@mosetta/content/i18n-host';
import type { TWorkbenchRoles } from '@mosetta/content/workbench';
import type { ISiteCode } from '@mosetta/server-action/core';
import type { IExecutionTarget, TDatabaseGrant, TRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import type { IRuntimeContextTarget, IWorkerLoader } from '@mosetta/server/types';
import type { IStoreConnector } from '@mosetta/stores';
import type { ITelemetrySink } from '@mosetta/telemetry-core';
import type { IProjectMcpOverride, IProjectRuntimeContext } from '@mosetta/tenancy';
import { HostPlatformError } from '../errors';
import type { IHostPreview } from '../bridges/hostPreview';
import type { IResourceReadAuthorityBinding } from '../bridges/hostResourceStore';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import type { IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import type { TActionMeasure } from './hostActionTelemetry';
import type { IHostIdentity } from './hostIdentity';
import type { IMediaDescriberPort } from './mediaDescribeHttp';
import type { TPeople } from './people';
import type { ICapabilityEvaluation } from './hostExecution';
import type { TProjectCapabilityAdmission } from './projectCapabilityAdmission';
import type { TPersonalExecution } from './personalExecution';
import type { TPlatformExecution } from './platformExecution';
import type { IResourceScopes } from './resourceScopes';
import type { TMediaDimensionsResolver } from './ssrMediaDimensions';
import type { TTrustedServiceSources } from '../palettes/systemPaletteOwners';

/** Host-served media route matcher (shared between host routing and @mosetta/media/host). */
export const hostMediaPath = (pathname: string): boolean => [MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH, MEDIA_LIST_PATH,
  '/__mosetta__/media/library', '/__mosetta__/media/approval'].includes(pathname) || parseMediaReference(pathname) !== null;

/** Host-served service handshake paths and door grants (shared with @mosetta/services/protocol). */
export const SERVICES_PATH = '/__mosetta__/services';
export const INSTALLATIONS_PATH = '/.well-known/mosetta/installations';
export const REPOSITORIES_GRANT = '@repositories';

export interface IServiceConnection {
  readonly brand: string;
  /** the publisher's origin */
  readonly publisher: string;
  readonly installation: string;
  readonly key: string;
  /** the palette's version it was connected at */
  readonly version: string;
  /** what the publisher may call here, as the person a call comes from */
  readonly grant: readonly string[];
  readonly at: string;
  readonly by: string;
  /** the parts it plays in the site's workbench, as its publisher offered it */
  readonly workbench?: TWorkbenchRoles;
}

export interface IServicesComposition {
  /** false — this composition cannot take that palette (not one it knows) */
  attach(connection: IServiceConnection): Promise<boolean>;
  detach(brand: string): Promise<void>;
}

export interface IDefaultService {
  readonly publisher: string;
  readonly brand: string;
}

/** how often a key may be let through — the call is counted when it is */
export interface IRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Optional host telemetry transport (absent = telemetry disabled, zero overhead). */
export interface IHostTelemetry {
  readonly sink: ITelemetrySink;
  readonly tokenSecret?: string;
}

export interface IHostConfig {
  readonly preview?: IHostPreview;
  readonly resourceReadAuthority?: IResourceReadAuthorityBinding;
  readonly siteIcon?: ((request: Request) => Promise<Response>) | null;
  /** Trusted platform source gets only this invocation's global Root port. Event only. */
  readonly platformExecution?: TPlatformExecution;
  readonly mediaFetch?: (request: Request) => Promise<Response>;
  readonly projectMemoryCommands?: ((request: Request) => Promise<Response>) | null;
  readonly contentCommands?: ((request: Request) => Promise<Response>) | null;
  readonly sourcePolicies?: IRootSourcePolicies;
  readonly contentSourcePolicy?: Pick<IRootSourcePolicyPort, 'bind'>;
  /** One inbound event only. Never put this port in a shared host configuration cache. */
  readonly identity?: IHostIdentity;
  /** Private invocation context after routing. Never retain this callback in a warm base config. */
  readonly execution?: (
    ...args: [...Parameters<TRequestExecution>, measure?: TActionMeasure, evaluation?: ICapabilityEvaluation]
  ) => ReturnType<TRequestExecution>;
  /** Resolved against the site's current project record before granting any private invocation. */
  readonly actionCapabilityAdmission?: TProjectCapabilityAdmission;
  /** Trusted source-qualified personal actions are classified after actual routing. Event only. */
  readonly personalExecution?: TPersonalExecution;
  /** Public API/palette routing metadata; it grants no callback authority. */
  readonly siteCode?: ISiteCode | null;
  /** Technical service connections; supplied by the host, never inferred from human credentials. */
  readonly serviceCall?: (
    request: Request,
    run: (request: Request, executionOverride?: TRequestExecution) => Promise<Response>,
    options?: { readonly defaultsBootstrap?: boolean },
  ) => Promise<Response | null>;
  /** the runner's registry for this project — with credentials, never handed to the browser */
  readonly providers: readonly IStoreConnector[];
  /** the browser-reachable public-code base (the CDN folder of this project) = the runner's default origin */
  readonly providerOrigin: string;
  /** canonical/hreflang/sitemap are built against this, never against the Worker's host */
  readonly publicOrigin: string;
  /** canonical platform subdomain origin for this project (e.g. `https://acme.mosetta.dev`) */
  readonly canonicalOrigin?: string | null;
  /** project-level allowlist of external HTTPS redirect origins (exact and `https://*.domain`) */
  readonly allowedRedirectOrigins?: readonly string[];
  /** Trusted transport for the same published site manifest the renderer uses. */
  readonly manifestFetch?: typeof fetch;
  readonly sessionSecret: string | null;
  readonly authOrigin: string | null;
  /** Public configured Root account URL; data only, never a credential or role. */
  readonly accountUrl?: string | null;
  /** The selected credential's current project allowances; empty on the warm public base. */
  readonly people: TPeople;
  /** Stable scope IDs from the project's registry; standalone hosts contain Common. */
  readonly scopeIds?: readonly string[];
  /** A narrow resource lookup port; otherwise read from the bound project store. */
  readonly resourceScopes?: IResourceScopes;
  /** Optional operator-configured edit paths; empty by default (tiles declare `private: true` and redirect via `HTTP_RESPONSE_TOKEN`). */
  readonly editPages?: readonly string[];
  /** Host authority scoped to this project. No runtime selection is accepted from a visitor. */
  readonly runtimeContext?: {
    read(target?: IRuntimeContextTarget): Promise<IProjectRuntimeContext & { readonly projectScope?: string }>;
    set(actorId: string, policy: IProjectRuntimeContext['policy']): Promise<boolean>;
    setHandler?(actorId: string, target: IRuntimeContextTarget, policy: IProjectRuntimeContext['policy'] | 'inherit'): Promise<boolean>;
  };
  readonly loader: IWorkerLoader | null;
  /** the translator behind `/__mosetta__/translate`; null when the host has none */
  readonly translator: ITranslator | null;
  /** the domain a session without an audience is valid under; null — anywhere */
  readonly platformDomain: string | null;
  /** the project's id — whose secrets its server modules are granted */
  readonly projectId?: string | null;
  /** the project's secrets, as its host keeps them; absent — none kept here */
  readonly secrets?: ProjectSecrets | null;
  /** the project's icon, worn by every page; absent — mosetta's */
  readonly icon?: { readonly current: string | null } | null;
  /** the distributions the project turned off (by namespace); none — all on */
  readonly disabledDistributions?: readonly string[];
  /** Render-only exclusions also cover service palettes awaiting the owner's consent. */
  readonly renderDisabled?: readonly string[];
  /** individually disabled palette UI slots or data extension points; absent — all enabled */
  readonly disabledExtensions?: readonly IDisabledExtension[];
  /** per-project MCP palette and action exposure overrides; absent — all enabled by default */
  readonly mcpOverrides?: readonly IProjectMcpOverride[];
  /** legacy palette releases (`pkg@ver`) emergency-retired from ServerAction calls */
  readonly retiredPaletteVersions?: readonly string[];
  /** how often one address may call a module's actions as a visitor; absent — no limit */
  readonly publicActions?: IRateLimiter | null;
  /** Host-provided factory for an isolate's project database grant (Layer 1 adapter). */
  readonly databaseGrant?: (projectId: string, ctx?: IHostContext) => TDatabaseGrant | undefined;
  /** Host-provided client IP address extractor for rate limiting (Layer 1 adapter). */
  readonly clientIp?: (request: Request) => string | undefined;
  /**
   * The way to ANOTHER site — a service's publisher, a consumer confirming a connection.
   * Absent — the network.
   */
  readonly siteFetch?: typeof fetch | null;
  /** where the site's composition takes a palette connected as a service — absent: nowhere */
  readonly composition?: IServicesComposition | null;
  /** the services every site of this host takes — connected when an editor opens the workbench */
  readonly defaultServices?: readonly IDefaultService[];
  readonly paletteService?: IPaletteService;
  /** optional telemetry sink and browser ingest token configuration */
  readonly telemetry?: IHostTelemetry | null;
  /** optional AI vision describer for Media 2.0 "Describe with AI" */
  readonly mediaDescriber?: IMediaDescriberPort | null;
  /** optional batch media dimension lookup for 0-CLS SSR HTML enrichment */
  readonly mediaDimensions?: TMediaDimensionsResolver | null;
  /** optional operator override for trusted same-instance system palette sources */
  readonly trustedServiceSources?: TTrustedServiceSources;
  /** optional publisher origin resolver for anonymous `remote: true` server actions without an installation */
  readonly remoteActionOrigin?: (target: IExecutionTarget) => string | null;
}

/** a malformed registry is a configuration error worth failing loudly on — silence would serve nothing */
export class ProjectConfigError extends HostPlatformError {
  constructor(message: string, parentError?: Error) {
    super({
      appErrorType: 'PROJECT_CONFIG_ERROR',
      message,
      status: 500,
      exposure: 'internal',
      parentError,
    });
  }
}

/** the project an installation of one project keeps its secrets under, unless PROJECT_ID names another */
export const HOST_PROJECT = 'site';
