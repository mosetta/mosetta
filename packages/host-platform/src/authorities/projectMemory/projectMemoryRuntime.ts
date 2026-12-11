import { AccessPassVerifier, CurrentProjectAccess, IdentityError } from '@mosetta/identity';
import { PROJECT_MEMORY_MIGRATIONS, SqlIdentitySessions, SqlProjectMemoryRepository, SqlProjectResourceCatalogues, SqlRegistry } from '@mosetta/tenancy';
import type { IPerson, IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { databaseOf } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IStoreConnector } from '@mosetta/stores';
import type { ProjectPermissionCatalogues } from '../../permissions/projectPermissions';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';
import { requestScopedPermissions } from '../content/contentRuntime';
import { MaterializedProjectAuthorization } from '../resourceAuthority';
import { ProjectMemoryAuthority } from './projectMemoryAuthority';
import { RootProjectMemory } from './projectMemory';
import { RootProjectMemoryController } from './projectMemoryController';

export interface IProjectMemoryRepositoriesPort {
  mine(person: IPerson): Promise<readonly { readonly fullName: string; readonly installationId: number }[]>;
}

export interface IPortableProjectMemoryRuntime {
  readonly database: ISqlDatabase;
  readonly verifier: AccessPassVerifier;
  readonly ttlMs: number;
  readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  readonly permissions: ProjectPermissionCatalogues;
  readonly internalDatabase: (projectId: string) => IDatabaseRpc | null;
  readonly sourcePolicy: IRootSourcePolicyPort;
  readonly repositories?: IProjectMemoryRepositoriesPort | null;
}

const MAX_MIGRATED_PROJECT_CACHE = 2048;
const migratedProjectMemory = new Set<string>();

async function ensureProjectMemoryMigrated(projectId: string, internal: IDatabaseRpc): Promise<void> {
  if (migratedProjectMemory.has(projectId)) return;
  await internal.migrate(PROJECT_MEMORY_MIGRATIONS);
  if (migratedProjectMemory.size >= MAX_MIGRATED_PROJECT_CACHE) {
    const oldest = migratedProjectMemory.values().next().value;
    if (oldest !== undefined) migratedProjectMemory.delete(oldest);
  }
  migratedProjectMemory.add(projectId);
}

interface IOpenProjectMemoryOptions {
  readonly projectId: string;
  readonly originalPass: string;
  readonly config: IPortableProjectMemoryRuntime;
  readonly bound: IRootSourceAdmission;
}

async function openProjectMemory(options: IOpenProjectMemoryOptions): Promise<RootProjectMemory> {
  const { projectId, originalPass, config, bound } = options;
  if (bound.slot !== 'content' && bound.slot !== 'platform') throw new IdentityError('FORBIDDEN');
  if (!Number.isSafeInteger(config.ttlMs) || config.ttlMs < 0) throw new IdentityError('INVALID_CONFIG');
  const proof = await config.verifier.verify(originalPass);
  const catalogues = new SqlProjectResourceCatalogues(config.database);
  const people = new SqlRegistry(config.database);
  const [actual, person] = await Promise.all([
    catalogues.source(projectId),
    people.user({ id: proof.personId }),
  ]);
  if (actual.project.status !== 'active' || (bound.slot === 'content' && actual.project.ready !== true) || !actual.sourceKey) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  const sessions = new SqlIdentitySessions(config.database);
  const scopedPermissions = requestScopedPermissions(config.permissions);
  const projectSource = new MaterializedProjectAuthorization(catalogues, people, actual.sourceKey, config.providers, scopedPermissions, Date.now, actual);
  const current = new CurrentProjectAccess(sessions, sessions, projectSource, Date.now, config.ttlMs);
  const authority = await ProjectMemoryAuthority.bind(projectId, originalPass, config.verifier, current, {
    slot: bound.slot,
    seal: bound.seal,
    check: async () => {
      await config.sourcePolicy.check(bound);
    },
  });
  const internal = config.internalDatabase(projectId);
  if (!internal) throw new IdentityError('IDENTITY_UNAVAILABLE');
  await ensureProjectMemoryMigrated(projectId, internal);
  authority.checkpoint();
  if (!person) throw new IdentityError('FORBIDDEN');
  const repository = new SqlProjectMemoryRepository(databaseOf(internal));
  return new RootProjectMemory({
    database: config.database,
    authority,
    repository,
    actor: person,
    repositories: async (personId) => {
      if (personId !== person.id || !config.repositories) throw new IdentityError('FORBIDDEN');
      return config.repositories.mine(person);
    },
  });
}

/** Construct per host event after actual resolved source/SRI admission, never in a warm module. */
export function portableProjectMemoryController(projectId: string, config: IPortableProjectMemoryRuntime, source: IRootSourceAdmission): RootProjectMemoryController {
  const bound = { ...source, seal: { ...source.seal } };
  return new RootProjectMemoryController(projectId, (actualProjectId, originalPass) => {
    if (actualProjectId !== projectId || bound.slot !== 'content') throw new IdentityError('FORBIDDEN');
    return openProjectMemory({ projectId, originalPass, config, bound });
  });
}

export interface IProjectMemoryInitialization {
  createNotes(input: { readonly scopeId: 'common'; readonly text: string }): ReturnType<RootProjectMemory['createNotes']>;
  linkResource(input: { readonly scopeId: 'common'; readonly link: Parameters<RootProjectMemory['linkResource']>[0]['link'] }): ReturnType<RootProjectMemory['linkResource']>;
}

/** Private platform bootstrap after Root created the actual project. No seed import or overwrite path. */
export async function portableProjectMemoryForPlatformInitialization(
  ...args: [projectId: string, originalPass: string, config: IPortableProjectMemoryRuntime, source: IRootSourceAdmission]
): Promise<IProjectMemoryInitialization> {
  const [projectId, originalPass, config, source] = args;
  const proof = await config.verifier.verify(originalPass);
  if (proof.kind !== 'session' || source.slot !== 'platform') throw new IdentityError('FORBIDDEN');
  const memory = await openProjectMemory({ projectId, originalPass, config, bound: { ...source, seal: { ...source.seal } } });
  return {
    createNotes: (input) => {
      if (input.scopeId !== 'common') throw new IdentityError('FORBIDDEN');
      return memory.createNotes(input);
    },
    linkResource: (input) => {
      if (input.scopeId !== 'common') throw new IdentityError('FORBIDDEN');
      return memory.linkResource(input);
    },
  };
}
