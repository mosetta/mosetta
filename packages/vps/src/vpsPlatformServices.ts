import { identityConsumerConfigOf, identityVerifierOf } from '@mosetta/auth-service';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import type { servePlatformProject } from '@mosetta/host-platform/wiring';
import { IdentityError } from '@mosetta/identity';
import {
  SealedServiceConnections,
  portableServiceInstallationsOf,
  portableServiceManagementOf,
  portableServiceTechnicalOf,
  serviceCallFor,
} from '@mosetta/services';
import { caddyClientIp } from './clientIp';
import type { VpsDatabaseRegistry } from './vpsDatabaseRegistry';
import type { IVpsResolvedConfig } from './vpsEnvConfig';
import type { VpsPlatformAuthorities } from './vpsPlatformAuthorities';

export type TPlatformServiceCallArg = Parameters<
  NonNullable<Parameters<typeof servePlatformProject>[1]['createServiceCall']>
>[0];

export interface IPlatformServiceCallDeps {
  readonly config: IVpsResolvedConfig;
  readonly db: VpsDatabaseRegistry;
  readonly authorities: VpsPlatformAuthorities;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
}

/** Wires project-scoped technical, connection, installation, and management service calls for VPS platform hosts. */
export function buildPlatformServiceCall(
  deps: IPlatformServiceCallDeps,
  arg: TPlatformServiceCallArg,
): ReturnType<typeof serviceCallFor> {
  const { project, origin, config, siteFetch, platform, identity, ctx } = arg;
  const { config: cfg, db, authorities, identityConsumerEnv } = deps;
  const serviceIdentity = identity ?? {
    callbackCaller: () => Promise.resolve(null),
    delegate: () => Promise.reject(new IdentityError('INVALID_PASS')),
  };
  const hasInternal = Boolean(db.openInternalDatabase(project.id));
  const services = {
    secret: config.sessionSecret,
    technical: portableServiceTechnicalOf({
      projectId: project.id,
      origin,
      scheme: cfg.scheme,
      platform: () => authorities.platformConfigOf({ freshRegistry: true }),
      primary: () => db.strongRegistryDb,
      internal: db.openInternalDatabase,
    }),
    connections: platform.secrets ? new SealedServiceConnections({ values: platform.secrets, projectId: project.id, cacheMs: 5 * 60_000 }) : null,
    installations: hasInternal ? portableServiceInstallationsOf(db.openInternalDatabase, project.id) : null,
    fetch: siteFetch,
    runAction: null,
    composition: config.composition,
    defaults: config.defaultServices,
  };
  const managedServices = identity
    ? {
      ...services,
      management: portableServiceManagementOf({
        identity,
        projectId: project.id,
        host: services,
        scheme: cfg.scheme,
        platform: () => authorities.platformConfigOf({ freshRegistry: true }),
        database: () => db.strongRegistryDb,
        internal: db.openInternalDatabase,
        verifier: () => identityVerifierOf(identityConsumerEnv),
        ttlMs: () => identityConsumerConfigOf(identityConsumerEnv).ttlMs,
      }),
    }
    : services;
  return serviceCallFor(serviceIdentity, ctx, {
    projectId: project.id,
    origin,
    services: managedServices,
    clientIp: caddyClientIp,
  });
}
