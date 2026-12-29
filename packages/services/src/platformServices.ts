import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import type { IHostInvocationIdentity, IRootSourceAdmission, IRootSourcePolicies, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import { providersFor } from '@mosetta/host-platform/platform';
import { apiOriginOf, subdomainOf, withApiInternalSecret } from '@mosetta/host-platform/host-wiring';
import type { IPortablePlatformConfig } from '@mosetta/host-platform/wiring';
import { databaseOf } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { SqlProjectResourceCatalogues, SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { SealedServiceConnections } from './protocol';
import type { IInstallations, IServiceManagementPort, IServicesHost } from './protocol';
import type { IServiceHostRuntime } from './serviceHost';
import { GuardedServiceInstallations } from './serviceInstallationsIo';
import type { TServiceRun } from './serviceInvocation';
import { serviceManagementOf } from './serviceManagementIo';
import { RootServiceTechnical } from './serviceTechnicalIo';
import type { IServiceTechnicalPort } from './serviceTechnicalIo';

/** Options for `portableServiceTechnicalOf`. */
export interface IPortableServiceTechnicalOptions {
  readonly projectId: string;
  readonly origin: string;
  readonly scheme?: 'http' | 'https';
  readonly platform: () => Pick<IPortablePlatformConfig, 'sessionSecret' | 'projectsDomain'>;
  readonly primary: () => ISqlDatabase | null;
  readonly internal: (projectId: string) => IDatabaseRpc | null;
}

/** Options for `portableServiceManagementOf`. */
export interface IPortableServiceManagementOptions {
  readonly identity: IHostInvocationIdentity;
  readonly projectId: string;
  readonly host: IServicesHost;
  readonly scheme?: 'http' | 'https';
  readonly platform: () => Pick<IPortablePlatformConfig, 'secrets' | 'storeTemplate' | 'projectsDomain' | 'registry' | 'permissionCatalogues'>;
  readonly database: () => ISqlDatabase | null;
  readonly internal: (projectId: string) => IDatabaseRpc | null;
  readonly verifier: () => AccessPassVerifier;
  readonly ttlMs: () => number;
}

/** Options for `createPlatformServiceHostRuntime`. */
export interface IPlatformServiceHostRuntimeOptions {
  readonly platform: IPortablePlatformConfig;
  readonly internalSecret: string | undefined;
  readonly sourcePolicies?: IRootSourcePolicies;
  readonly contentSourcePolicy?: () => IRootSourcePolicyPort | undefined;
  readonly internalDatabase: (projectId: string) => IDatabaseRpc | null;
  readonly scheme?: 'http' | 'https';
  readonly clientIpHeader?: string;
  readonly serveService: (request: Request, publisher: IProjectRecord, admit: (request: Request, run: TServiceRun) => Promise<Response>) => Promise<Response>;
  readonly serveReentry: (request: Request, content?: IRootSourceAdmission) => Promise<Response>;
}

function parseSharedOriginSubdomain(origin: string, projectsDomain: string, scheme: 'http' | 'https'): string | null {
  const url = new URL(origin);
  const suffix = `.${projectsDomain}`;
  if (url.origin !== origin || url.protocol !== `${scheme}:` || url.port || !url.hostname.endsWith(suffix)) {
    return null;
  }
  return url.hostname.slice(0, -suffix.length);
}

function isSharedActiveProject(
  actual: IProjectRecord | null,
  expectedOrigin: string,
  domain: { readonly scheme: 'http' | 'https'; readonly projectsDomain: string },
): actual is IProjectRecord {
  return Boolean(
    actual
    && actual.mode === 'shared'
    && actual.status === 'active'
    && actual.ready === true
    && `${domain.scheme}://${actual.subdomain}.${domain.projectsDomain}` === expectedOrigin,
  );
}

/** Existing rows only; normal technical reads never create or migrate INTERNAL tables. */
export function portableServiceInstallationsOf(
  openInternal: (projectId: string) => IDatabaseRpc | null,
  projectId: string,
): IInstallations {
  const read = (): GuardedServiceInstallations => {
    const database = openInternal(projectId);
    if (!database) throw new IdentityError('INVALID_CONFIG');
    return new GuardedServiceInstallations(databaseOf(database), {
      step: () => Promise.reject(new IdentityError('FORBIDDEN')),
    });
  };
  return {
    byId: (id) => read().byId(id),
    list: () => read().list(),
    create: () => Promise.reject(new IdentityError('FORBIDDEN')),
    setStatus: () => Promise.reject(new IdentityError('FORBIDDEN')),
  };
}

/** Lazy event-local Root adapter; public SSR neither opens SQL nor reads a technical key. */
export function portableServiceTechnicalOf(options: IPortableServiceTechnicalOptions): IServiceTechnicalPort {
  let selected: RootServiceTechnical | null = null;
  const scheme = options.scheme ?? 'https';
  const configured = (): RootServiceTechnical => {
    if (selected) return selected;
    const platform = options.platform();
    const primary = options.primary();
    const internal = options.internal(options.projectId);
    if (!primary || !internal) throw new IdentityError('INVALID_CONFIG');
    const registry = new SqlRegistry(primary);
    const catalogues = new SqlProjectResourceCatalogues(primary);
    selected = new RootServiceTechnical({
      primary,
      internal: databaseOf(internal),
      projectId: options.projectId,
      origin: options.origin,
      secret: platform.sessionSecret,
      project: async (asked) => {
        const subdomain = parseSharedOriginSubdomain(asked, platform.projectsDomain, scheme);
        if (subdomain === null) return null;
        const actual = await registry.bySubdomain(subdomain);
        if (!isSharedActiveProject(actual, asked, { scheme, projectsDomain: platform.projectsDomain })) {
          throw new IdentityError('FORBIDDEN');
        }
        const source = await catalogues.source(actual.id);
        if (source.project.status !== 'active' || source.project.ready !== true || !source.sourceKey) {
          throw new IdentityError('FORBIDDEN');
        }
        return { id: actual.id, sourceKey: source.sourceKey, generation: source.sourceGeneration };
      },
    });
    return selected;
  };
  return {
    outgoing: (input) => configured().outgoing(input),
    incoming: (input) => configured().incoming(input),
    remove: (installation) => configured().remove(installation),
  };
}

/** Fresh Root event adapter for service management mutations without implicit migrations. */
export function portableServiceManagementOf(options: IPortableServiceManagementOptions): IServiceManagementPort {
  let selected: IServiceManagementPort | null = null;
  const scheme = options.scheme ?? 'https';
  const configured = (): IServiceManagementPort => {
    if (selected) return selected;
    const platform = options.platform();
    const database = options.database();
    const internal = options.internal(options.projectId);
    if (!database || !internal || !platform.secrets) throw new IdentityError('INVALID_CONFIG');
    const ttlMs = options.ttlMs();
    selected = serviceManagementOf(options.identity, {
      database,
      internal: databaseOf(internal),
      projectId: options.projectId,
      host: options.host,
      secrets: platform.secrets,
      verifier: options.verifier(),
      ttlMs,
      providers: (project) => providersFor(platform.storeTemplate, project),
      permissions: platform.permissionCatalogues ?? new ProjectPermissionCatalogues(fetch, Date.now, ttlMs),
      publisher: async (origin) => {
        const subdomain = parseSharedOriginSubdomain(origin, platform.projectsDomain, scheme);
        if (subdomain === null) return null;
        const actual = await platform.registry.bySubdomain(subdomain);
        return isSharedActiveProject(actual, origin, { scheme, projectsDomain: platform.projectsDomain }) ? actual : null;
      },
    });
    return selected;
  };
  return {
    human: (request) => configured().human(request),
    defaults: (wanted) => configured().defaults(wanted),
  };
}

/** Portable builder for IServiceHostRuntime used by ServiceInvocation and ServiceCallback entrypoints. */
export function createPlatformServiceHostRuntime(options: IPlatformServiceHostRuntimeOptions): IServiceHostRuntime {
  const { platform } = options;
  const scheme = options.scheme ?? 'https';
  const expectedProtocol = `${scheme}:`;
  const origin = (project: IProjectRecord): string => `${scheme}://${project.subdomain}.${platform.projectsDomain}`;
  const api = apiOriginOf(platform, scheme);
  return {
    sourcePolicies: options.sourcePolicies,
    contentSourcePolicy: {
      bind: (target, slot) => options.contentSourcePolicy?.()?.bind(target, slot) ?? Promise.resolve(null),
    },
    registry: platform.registry,
    apiOrigin: api,
    clientIpHeader: options.clientIpHeader,
    project: async (value) => {
      const url = new URL(value);
      if (url.origin !== value || url.protocol !== expectedProtocol || url.port) return null;
      const subdomain = subdomainOf(url.hostname, platform.projectsDomain);
      const project = subdomain ? await platform.registry.bySubdomain(subdomain) : null;
      return project && origin(project) === value ? project : null;
    },
    origin,
    connections: (project) => {
      if (!platform.secrets) throw new IdentityError('INVALID_CONFIG');
      return new SealedServiceConnections({ values: platform.secrets, projectId: project.id });
    },
    installations: (project) => {
      const database = options.internalDatabase(project.id);
      if (!database) throw new IdentityError('INVALID_CONFIG');
      return portableServiceInstallationsOf(options.internalDatabase, project.id);
    },
    publisher: (request, publisher, admit) => options.serveService(request, publisher, admit),
    forward: (request, content) => {
      const url = new URL(request.url);
      if (api && platform.api && url.origin === api) {
        return platform.api.fetch(withApiInternalSecret(request, options.internalSecret));
      }
      if (url.protocol !== expectedProtocol || url.port || subdomainOf(url.hostname, platform.projectsDomain) === null) {
        return Promise.reject(new IdentityError('FORBIDDEN'));
      }
      return options.serveReentry(request, content);
    },
  };
}
