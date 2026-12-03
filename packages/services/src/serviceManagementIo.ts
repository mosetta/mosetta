import { FixedCredentialProjectAuthority, rootResourceRuntime } from '@mosetta/host-platform/authorities';
import type { IRootResourceRuntimeConfig } from '@mosetta/host-platform/authorities';
import type { IHostInvocationIdentity } from '@mosetta/host-platform/bridges';
import { IdentityError, IdentitySecrets, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import { SqlProjectIo } from '@mosetta/tenancy';
import type { IProjectIoOperation, IProjectIoTarget, IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { SealedServiceConnections, ServiceProtocolCodec } from './protocol';
import type {
  IDefaultService,
  IServiceConnections,
  IServiceManagementPort,
  IServiceMutationSession,
  IServicesHost,
} from './protocol';
import { GuardedServiceComposition } from './serviceCompositionIo';
import { GuardedServiceInstallations } from './serviceInstallationsIo';
import { GuardedServiceSecrets } from './serviceSecretsIo';

export interface IRootServiceIoConfig extends IRootResourceRuntimeConfig {
  readonly projectId: string;
  readonly secrets: ProjectSecrets;
  readonly internal: ISqlDatabase;
  readonly host: IServicesHost;
  publisher(origin: string): Promise<IProjectRecord | null>;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const BODYLESS_STATUSES = new Set([204, 205, 304]);

async function sha256Hex(payload: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', payload);
  return [...new Uint8Array(digest)].map((one) => one.toString(16).padStart(2, '0')).join('');
}

function buildGuardedConnections(held: IServiceConnections, wanted?: IDefaultService): IServiceConnections {
  if (!wanted) return held;
  return {
    list: () => held.list(),
    get: (brand) => held.get(brand),
    declined: () => held.declined(),
    put: (connection) => {
      if (connection.brand !== wanted.brand || connection.publisher !== wanted.publisher) {
        throw new IdentityError('FORBIDDEN');
      }
      return held.put(connection);
    },
    remove: () => Promise.reject(new IdentityError('FORBIDDEN')),
    decline: () => Promise.reject(new IdentityError('FORBIDDEN')),
  };
}

function buildGuardedFetch(baseFetch: typeof fetch, executor: SqlProjectIo, handle: object): typeof fetch {
  return async (input, init) => {
    const prepared = new Request(input, init);
    if (!MUTATING_METHODS.has(prepared.method)) return baseFetch(prepared);
    const bytes = await prepared.clone().arrayBuffer();
    const bodyHash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))];
    const digest = await ProjectCataloguePolicy.hash(
      JSON.stringify([prepared.url, prepared.method, [...prepared.headers], bodyHash]),
    );
    return executor.step(handle, crypto.randomUUID(), digest, async (checkpoint) => {
      checkpoint();
      const response = await baseFetch(prepared);
      const body = await response.arrayBuffer();
      if (response.status >= 500 || (response.status >= 300 && response.status < 400)) {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      return {
        confirmed: true,
        status: response.status,
        value: new Response(BODYLESS_STATUSES.has(response.status) ? null : body, response),
      };
    });
  };
}

/** Selected pass stays in this event. Root config/defaults cannot come from a public body. */
export function serviceManagementOf(identity: IHostInvocationIdentity, config: IRootServiceIoConfig): IServiceManagementPort {
  let captured: IProjectIoTarget | null = null;
  const open = async (request: Request | null, wanted?: IDefaultService): Promise<IServiceMutationSession> => {
    if (wanted && !(config.host.defaults ?? []).some((one) => one.brand === wanted.brand && one.publisher === wanted.publisher)) {
      throw new IdentityError('FORBIDDEN');
    }
    const payload = request
      ? new Uint8Array(await request.clone().arrayBuffer())
      : new TextEncoder().encode(JSON.stringify(wanted));
    const payloadDigest = await sha256Hex(payload);
    let mutation: IServiceMutationSession | null = null;
    const port = await identity.bindInvocation(async (selected) => {
      const runtime = await rootResourceRuntime(config, config.projectId, selected.credential);
      if (runtime.source.project.ready !== true) throw new IdentityError('FORBIDDEN');
      const permission = wanted ? 'services.defaults' : 'services.manage';
      const authority = new FixedCredentialProjectAuthority(selected.credential, config.projectId, permission, config.verifier, runtime.current);
      const check = await authority.read(captured ?? undefined);
      const target: IProjectIoTarget = {
        projectId: config.projectId,
        name: 'services',
        sourceKey: check.catalogue.sourceKey,
        sourceGeneration: check.catalogue.sourceGeneration,
        providerGeneration: await ProjectCataloguePolicy.hash(
          JSON.stringify(['root-service-internal-v1', config.projectId, check.catalogue.sourceKey]),
        ),
      };
      if (captured && JSON.stringify(captured) !== JSON.stringify(target)) throw new IdentityError('FORBIDDEN');
      captured = Object.freeze(target);
      const operation: IProjectIoOperation = {
        id: crypto.randomUUID(),
        nonce: crypto.randomUUID(),
        capability: IdentitySecrets.random(),
        target,
        permission,
        payloadDigest,
        credentialKey: await IdentitySecrets.hash(selected.credential),
        originalProof: selected.proof,
      };
      const executor = new SqlProjectIo(config.database, () => authority.read(target));
      const handle = await executor.open(operation);
      const defaults = wanted ? new Set([ServiceProtocolCodec.brandSecretName(wanted.brand)]) : undefined;
      const secrets = config.secrets.withStore(
        (store) => new GuardedServiceSecrets({
          db: config.database,
          underlying: store,
          operation,
          executor,
          handle,
          defaults,
        }),
      );
      const connections = buildGuardedConnections(
        new SealedServiceConnections({ values: secrets, projectId: config.projectId, now: Date.now, cacheMs: 0 }),
        wanted,
      );
      const installations = new GuardedServiceInstallations(config.internal, {
        step: (digest, send) => executor.step(handle, crypto.randomUUID(), digest, async (checkpoint, deadlineMs) => {
          const value = await send({ checkpoint, deadlineMs });
          return { confirmed: true, status: 204, value };
        }),
      });
      const composition = new GuardedServiceComposition({
        db: config.database,
        operation,
        executor,
        handle,
        publisher: config.publisher,
        transitioned: (previous, next) => {
          if (!captured || captured.sourceGeneration !== previous) throw new IdentityError('FORBIDDEN');
          captured = Object.freeze({ ...captured, sourceGeneration: next });
        },
        defaults: wanted ? new Set([`${wanted.brand}\n${wanted.publisher}`]) : undefined,
      });
      const guardedFetch = buildGuardedFetch(config.host.fetch, executor, handle);
      mutation = {
        host: { ...config.host, management: undefined, connections, installations, composition, fetch: guardedFetch },
        finish: () => executor.finish(handle),
      };
      return { fetch: () => Promise.resolve(new Response(null, { status: 204 })) };
    }, wanted ? { allowEditNavigation: true } : undefined);
    if (!port || !mutation) throw new IdentityError('INVALID_PASS');
    return mutation;
  };
  return {
    human: (request) => open(request),
    defaults: (wanted) => open(null, wanted),
  };
}
