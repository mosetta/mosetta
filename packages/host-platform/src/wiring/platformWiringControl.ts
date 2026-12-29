import { createContentSchemas } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import { ProjectAllowances } from '@mosetta/identity/authorization';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { publicBaseOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlProjectResourceCatalogues, SqlRegistry } from '@mosetta/tenancy';
import type { IProjectMediaStorageBinding, IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import type { IPortableProjectCreationRuntime } from '../authorities/platform/platformCreation';
import type { IProjectPurgePorts } from '../gc/projectPurge';
import { rootProjectRetirement } from '../authorities/platform/projectRetirement';
import { MaterializedProjectAuthorization } from '../authorities/resourceAuthority';
import { RegistryIdentityConsent, RegistryProjectAuthorization } from '../authorization/projectAuthorization';
import type { IProjectAuthorizationBinding } from '../authorization/projectAuthorization';
import type { IRootPlatformAuthorityBinding } from '../bridges/platformAuthorityPort';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { PortablePlatformAuthority } from '../orchestrators/platformAuthority';
import type { IPlatformStartServices } from '../orchestrators/platformStart';
import { projectPermissions } from '../permissions/projectPermissions';
import type { TPermissionIndexCheck } from '../permissions/projectPermissions';
import { contentStoreOf, providersFor } from '../platform/provisioning';
import type { IPlatformDistribution } from '../platform/provisioning';
import { platformDistributions } from './projectWiring';
import type { IPortablePlatformConfig, IRootProjectTemplateData } from './platformWiringConfig';

export interface IPortablePlatformControlOptions {
  readonly database: ISqlDatabase | null;
  readonly cabinetProjectId: string | undefined;
  readonly projectPurge?: IProjectPurgePorts;
  readonly hasSourcePolicyConfig: boolean;
  readonly policies: () => IRootSourcePolicyPort | undefined;
  readonly platform: () => IPortablePlatformConfig;
  readonly verifier: () => AccessPassVerifier;
  readonly ttlMs: () => number;
  readonly contentFetch: () => typeof fetch;
  readonly internalDatabase: (projectId: string) => IDatabaseRpc | null;
  readonly hasInternalDatabase: boolean;
  readonly templateData: IRootProjectTemplateData | undefined;
  readonly createMediaBinding: (project: IProjectRecord, providers: readonly IStoreConnector[]) => Promise<IProjectMediaStorageBinding>;
  readonly assertPublishedMedia: (database: ISqlDatabase, projectId: string, document: unknown) => Promise<void>;
  readonly internalMigrations: IPortableProjectCreationRuntime['internalMigrations'];
  readonly startServices?: IPlatformStartServices;
}

const MAX_CACHED_DISTRIBUTION_BASES = 64;
const knownDistributions = new Map<string, () => Promise<readonly IPlatformDistribution[]>>();

function cachedDistributionsFor(publicCode: string): () => Promise<readonly IPlatformDistribution[]> {
  const base = publicCode.endsWith('/') ? publicCode : `${publicCode}/`;
  let known = knownDistributions.get(base);
  if (!known) {
    if (knownDistributions.size >= MAX_CACHED_DISTRIBUTION_BASES) {
      const oldest = knownDistributions.keys().next().value;
      if (oldest !== undefined) knownDistributions.delete(oldest);
    }
    known = platformDistributions(base);
    knownDistributions.set(base, known);
  }
  return known;
}

/** Portable Root platform control authority (cabinet project creation, retirement, settings, start). */
export function portablePlatformControlAuthorityOf(options: IPortablePlatformControlOptions): IRootPlatformAuthorityBinding | undefined {
  const database = options.database;
  const cabinetProjectId = options.cabinetProjectId?.trim();
  if (!database || !cabinetProjectId || !options.hasSourcePolicyConfig) return undefined;
  return new PortablePlatformAuthority(options.policies, () => {
    const platform = options.platform();
    const sourcePolicy = options.policies();
    if (!sourcePolicy) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const contentFetch = options.contentFetch();
    const base = {
      database,
      verifier: options.verifier(),
      ttlMs: options.ttlMs(),
      providers: (project: IProjectRecord) => providersFor(platform.storeTemplate, project),
      permissions: platform.permissionCatalogues ?? projectPermissions,
      internalDatabase: options.internalDatabase,
      sourcePolicy,
      fetch: contentFetch,
    };
    const configured = options.templateData;
    const templateSubdomain = configured?.templateSubdomain ?? 'template';
    const provisioning = {
      registry: new SqlRegistry(database),
      templateSubdomain,
      projectsDomain: platform.projectsDomain,
      platformDomain: platform.platformDomain,
      newcomerLimit: configured?.newcomerLimit ?? 0,
      supportsRetirement: true,
      contentOf: (project: IProjectRecord) => contentStoreOf(platform.storeTemplate, project, contentFetch),
      distributions: async () => {
        const cabinet = await new SqlRegistry(database).byId(cabinetProjectId);
        if (!cabinet || cabinet.status !== 'active' || cabinet.ready !== true) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const publicCode = publicBaseOf(providersFor(platform.storeTemplate, cabinet));
        return publicCode ? cachedDistributionsFor(publicCode)() : [];
      },
    };
    return {
      ...base,
      cabinetProjectId,
      provisioning,
      startServices: options.startServices,
      setting: (module, name) => platform.secrets ? platform.secrets.resolve(cabinetProjectId, '@mosetta/platform', module, name) : Promise.resolve(null),
      creation: (): IPortableProjectCreationRuntime => {
        if (!configured || !options.hasInternalDatabase || !Array.isArray(configured.templateEntities) || !configured.templateEntities.length) {
          throw new IdentityError('INVALID_CONFIG');
        }
        return {
          ...base,
          ...configured,
          createMediaBinding: options.createMediaBinding,
          assertPublishedMedia: options.assertPublishedMedia,
          internalMigrations: options.internalMigrations,
          schemas: createContentSchemas(serverSchemaBuilder),
        };
      },
      removeProject: async (...removeArgs: [originalPass: string, project: IProjectRecord, confirm: string, source: IRootSourceAdmission]) => {
        const [originalPass, project, confirm, source] = removeArgs;
        const result = await rootProjectRetirement(project.id, originalPass, confirm, { ...base, cabinetProjectId, templateSubdomain, projectPurge: options.projectPurge }, source);
        platform.invalidatePublicProject?.(project.subdomain);
        return result;
      },
    };
  });
}

/** Portable project authorization source served by platform over secret-guarded internal HTTP. */
export function portableProjectAuthorizationSourceOf(options: {
  readonly permissions?: typeof projectPermissions;
  /** Call-local verification only. Keep the catalogue shared with consent and mutation checks. */
  readonly indexCheck?: TPermissionIndexCheck;
  readonly database: () => ISqlDatabase | null;
  readonly platform: () => Pick<IPortablePlatformConfig, 'registry' | 'storeTemplate' | 'projectsDomain' | 'platformDomain' | 'cabinetOrigin'>;
}): IProjectAuthorizationBinding {
  const permissions = options.permissions ?? projectPermissions;
  const accountCreate = {
    isHuman: async (personId: string): Promise<boolean> => {
      const db = options.database();
      if (!db) return false;
      const row = await db.prepare('SELECT 1 AS ok FROM identities WHERE user_id = ? AND subject IS NOT NULL LIMIT 1').bind(personId).first<{ ok: number }>();
      return row !== null;
    },
  };
  const consentOf = (): RegistryIdentityConsent => {
    const config = options.platform();
    return new RegistryIdentityConsent(config.registry, (project) => providersFor(config.storeTemplate, project), permissions, config, accountCreate);
  };
  return {
    async mutationSnapshot(personId, projectId) {
      if (!ProjectAllowances.isId(personId) || !ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_REQUEST');
      const db = options.database();
      if (!db) throw new IdentityError('INVALID_CONFIG');
      const config = options.platform();
      const catalogues = new SqlProjectResourceCatalogues(db);
      const lookup = await catalogues.lookupSource(projectId);
      if (lookup.kind === 'missing') throw new IdentityError('FORBIDDEN');
      const project = lookup.kind === 'found' ? lookup.source.project : lookup.project;
      if (project.status !== 'active' || project.ready !== true || project.retired === true) {
        throw new IdentityError('FORBIDDEN');
      }
      if (lookup.kind !== 'found' || !lookup.source.sourceKey) {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      return new MaterializedProjectAuthorization(
        catalogues, new SqlRegistry(db), lookup.source.sourceKey, (record) => providersFor(config.storeTemplate, record), permissions, Date.now, lookup.source,
      ).read(personId, projectId, true);
    },
    consentTemplates: (personId, resource) => consentOf().templates(personId, resource),
    browserOrigin: (origin, projectId) => consentOf().browser(origin, projectId),
    async snapshot(personId, projectId, fresh) {
      try {
        if (!ProjectAllowances.isId(personId) || !ProjectAllowances.isId(projectId) || typeof fresh !== 'boolean') {
          throw new IdentityError('INVALID_REQUEST');
        }
        const config = options.platform();
        return await new RegistryProjectAuthorization(
          config.registry, (project) => providersFor(config.storeTemplate, project), permissions, Date.now, accountCreate, options.indexCheck,
        ).read(personId, projectId, fresh);
      } catch {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
    },
  };
}
