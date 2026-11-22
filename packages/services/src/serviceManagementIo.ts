import { IdentityError, IdentitySecrets, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IProjectIoOperation, IProjectIoTarget, IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { SqlProjectIo } from '@mosetta/tenancy';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import type { IHostInvocationIdentity } from '@mosetta/host-platform/bridges';
import type { IRootResourceRuntimeConfig } from '@mosetta/host-platform/authorities';
import { rootResourceRuntime } from '@mosetta/host-platform/authorities';
import { FixedCredentialProjectAuthority } from '@mosetta/host-platform/authorities';
import { connectionsOver } from './protocol';
import type { IDefaultService, IServiceManagementPort, IServiceMutationSession, IServicesHost } from './protocol';
import { GuardedServiceSecrets } from './serviceSecretsIo';
import { GuardedServiceInstallations } from './serviceInstallationsIo';
import { GuardedServiceComposition } from './serviceCompositionIo';

export interface IRootServiceIoConfig extends IRootResourceRuntimeConfig {
  readonly projectId: string;
  readonly secrets: ProjectSecrets;
  readonly internal: ISqlDatabase;
  readonly host: IServicesHost;
  publisher(origin: string): Promise<IProjectRecord | null>;
}
/** Selected pass stays in this event. Root config/defaults cannot come from a public body. */
export function serviceManagementOf(identity: IHostInvocationIdentity, config: IRootServiceIoConfig): IServiceManagementPort {
  let captured: IProjectIoTarget | null = null;
  const open = async (request: Request | null, wanted?: IDefaultService): Promise<IServiceMutationSession> => {
    if (wanted && !(config.host.defaults ?? []).some((one) => one.brand === wanted.brand && one.publisher === wanted.publisher)) throw new IdentityError('FORBIDDEN');
    const payload = request ? new Uint8Array(await request.clone().arrayBuffer()) : new TextEncoder().encode(JSON.stringify(wanted));
    const payloadDigest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', payload))].map((one) => one.toString(16).padStart(2, '0')).join('');
    let mutation: IServiceMutationSession | null = null;
    const port = await identity.bindInvocation(async (selected) => {
      const runtime = await rootResourceRuntime(config, config.projectId, selected.credential);
      if (runtime.source.project.ready !== true) throw new IdentityError('FORBIDDEN');
      const permission = wanted ? 'services.defaults' : 'services.manage';
      const authority = new FixedCredentialProjectAuthority(selected.credential, config.projectId, permission, config.verifier, runtime.current);
      const check = await authority.read(captured ?? undefined);
      const target: IProjectIoTarget = { projectId: config.projectId, name: 'services', sourceKey: check.catalogue.sourceKey,
        sourceGeneration: check.catalogue.sourceGeneration, providerGeneration: await ProjectCataloguePolicy.hash(JSON.stringify(['root-service-internal-v1', config.projectId, check.catalogue.sourceKey])) };
      if (captured && JSON.stringify(captured) !== JSON.stringify(target)) throw new IdentityError('FORBIDDEN');
      captured = Object.freeze(target);
      const operation: IProjectIoOperation = { id: crypto.randomUUID(), nonce: crypto.randomUUID(), capability: IdentitySecrets.random(), target,
        permission, payloadDigest, credentialKey: await IdentitySecrets.hash(selected.credential), originalProof: selected.proof };
      const executor = new SqlProjectIo(config.database, () => authority.read(target)), handle = await executor.open(operation);
      const defaults = wanted ? new Set(['SERVICE_' + wanted.brand.toUpperCase().replace(/-/g, '_')]) : undefined;
      const secrets = config.secrets.withStore((store) => new GuardedServiceSecrets(config.database, store, operation, executor, handle, defaults));
      const held = connectionsOver(secrets, config.projectId, Date.now, 0);
      const connections = !wanted ? held : { ...held, put: (connection: Parameters<typeof held.put>[0]) => {
        if (connection.brand !== wanted.brand || connection.publisher !== wanted.publisher) throw new IdentityError('FORBIDDEN');
        return held.put(connection);
      }, remove: () => Promise.reject(new IdentityError('FORBIDDEN')), decline: () => Promise.reject(new IdentityError('FORBIDDEN')) };
      const installations = new GuardedServiceInstallations(config.internal, { step: (digest, send) => executor.step(handle, crypto.randomUUID(), digest, async (checkpoint, deadlineMs) => {
        const value = await send({ checkpoint, deadlineMs }); return { confirmed: true, status: 204, value };
      }) });
      const composition = new GuardedServiceComposition(config.database, operation, executor, handle, config.publisher, (previous, next) => {
        if (!captured || captured.sourceGeneration !== previous) throw new IdentityError('FORBIDDEN');
        captured = Object.freeze({ ...captured, sourceGeneration: next });
      }, wanted ? new Set([wanted.brand + '\n' + wanted.publisher]) : undefined);
      const guardedFetch: typeof fetch = async (input, init) => {
        const prepared = new Request(input, init);
        if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(prepared.method)) return config.host.fetch(prepared);
        const bytes = await prepared.clone().arrayBuffer();
        const digest = await ProjectCataloguePolicy.hash(JSON.stringify([prepared.url, prepared.method, [...prepared.headers], [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]]));
        return executor.step(handle, crypto.randomUUID(), digest, async (checkpoint) => {
          checkpoint(); const response = await config.host.fetch(prepared);
          const body = await response.arrayBuffer();
          if (response.status >= 500 || response.status >= 300 && response.status < 400) throw new IdentityError('IDENTITY_UNAVAILABLE');
          return { confirmed: true, status: response.status, value: new Response([204, 205, 304].includes(response.status) ? null : body, response) };
        });
      };
      mutation = { host: { ...config.host, management: undefined, connections, installations, composition, fetch: guardedFetch }, finish: () => executor.finish(handle) };
      return { fetch: () => Promise.resolve(new Response(null, { status: 204 })) };
    }, wanted ? { allowEditNavigation: true } : undefined);
    if (!port || !mutation) throw new IdentityError('INVALID_PASS'); return mutation;
  };
  return { human: (request) => open(request), defaults: (wanted) => open(null, wanted) };
}
