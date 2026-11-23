import { CurrentIdentity, CurrentProjectAccess, IdentityContinuations, IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import {
  SqlContentManifest,
  SqlIdentitySessions,
  SqlMediaStorageBindings,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  SqlResourceReadGuard,
} from '@mosetta/tenancy';
import type {
  IProjectMediaStorageBinding,
  IProjectRecord,
  IResourceAuthorityCheck,
  IResourceCatalogueSource,
  IResourceOwnership,
  ISqlDatabase,
} from '@mosetta/tenancy';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IPreviewTarget } from '@mosetta/server/previewToken';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import type { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import {
  FixedCredentialResourceAuthority,
  FixedCredentialStoreReadAuthority,
  MaterializedProjectAuthorization,
  requestScopedPermissions,
} from '@mosetta/host-platform/authorities';
import { RootMediaResources } from './mediaResources';
import { RootMediaController } from './mediaController';
import { MediaPreviewGrants } from './mediaPreviewGrants';
import type { IMediaStorageBinding } from './storageModel';

export interface IMediaBackendOpen {
  readonly storage: IMediaStorageBinding;
  readonly readPreview?: (target: IPreviewTarget, ownership: IResourceOwnership) => Promise<unknown>;
}

/** Provider-agnostic storage port implemented by Cloudflare R2, S3/MinIO, or local storage adapters. */
export interface IMediaStorageBackend {
  open(source: IResourceCatalogueSource, providers: readonly IStoreConnector[], binding: IProjectMediaStorageBinding): Promise<IMediaBackendOpen>;
  available?(source: IResourceCatalogueSource, providers: readonly IStoreConnector[], binding: IProjectMediaStorageBinding): Promise<boolean>;
}

export interface IPortableMediaRuntime {
  readonly database: ISqlDatabase;
  readonly backend: IMediaStorageBackend;
  readonly permissions: ProjectPermissionCatalogues;
  readonly verifier: () => { readonly ttlMs: number; readonly verifier: AccessPassVerifier };
  providers(project: IProjectRecord): readonly IStoreConnector[];
  readonly previewKey: string;
  readonly sourcePolicy?: IRootSourcePolicyPort | null;
}

/** Portable per-event media controller over an injectable storage backend. */
export function portableRootMediaController(
  projectId: string,
  config: IPortableMediaRuntime,
  sourceAdmission?: IRootSourceAdmission,
): RootMediaController {
  const bound = sourceAdmission ? JSON.parse(JSON.stringify(sourceAdmission)) as IRootSourceAdmission : undefined;
  return new RootMediaController(projectId, async (originalPass) => {
    const catalogues = new SqlProjectResourceCatalogues(config.database);
    const source: IResourceCatalogueSource = await catalogues.source(projectId);
    if (!source.sourceKey || source.project.status !== 'active' || source.project.ready !== true) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const binding = await new SqlMediaStorageBindings(config.database).byProject(projectId);
    if (!binding) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const opened = await config.backend.open(source, config.providers(source.project), binding);
    // Public saved-reference redirects require neither verifier keys nor Root identity I/O.
    const sessions = new SqlIdentitySessions(config.database);
    const people = new SqlRegistry(config.database);
    const identity = originalPass ? config.verifier() : null;
    const scopedPermissions = requestScopedPermissions(config.permissions);
    const current = new CurrentProjectAccess(
      sessions,
      sessions,
      new MaterializedProjectAuthorization(catalogues, people, source.sourceKey, config.providers, scopedPermissions),
      Date.now,
      identity?.ttlMs ?? 0,
    );
    const verify = (): AccessPassVerifier => {
      if (!identity) throw new IdentityError('INVALID_PASS');
      return identity.verifier;
    };
    const sourcePolicy = bound ? async () => {
      if (bound.slot !== 'content' || !config.sourcePolicy) throw new IdentityError('FORBIDDEN');
      await config.sourcePolicy.check(bound);
      return { slot: bound.slot, ...bound.seal };
    } : undefined;
    const primary = new SqlResourceReadGuard(config.database);
    const readPrimary = sourcePolicy ? {
      lookup: primary.lookup.bind(primary),
      list: primary.list.bind(primary),
      confirm: async (ownership: IResourceOwnership, check: IResourceAuthorityCheck) => primary.confirm(ownership, { ...check, sourcePolicy: await sourcePolicy() }),
    } : primary;
    const authority = originalPass
      ? new FixedCredentialResourceAuthority(originalPass, verify(), current, ({ ownership }) => ({ permission: 'content.read', scopeId: ownership.scopeId! }), sourcePolicy).authority
      : null;
    const projectProviders = config.providers(source.project);
    const readPreview = async (target: IPreviewTarget, ownership: IResourceOwnership): Promise<unknown> => {
      const manifests = new SqlContentManifest(config.database);
      const entity = await manifests.readEntityById(projectId, ownership.resourceId);
      if (entity) {
        if (entity.deleted || entity.ownership.state !== 'live'
          || entity.ownership.incarnation !== ownership.incarnation
          || entity.ownership.accessVersion !== ownership.accessVersion
          || entity.kind !== target.kind || entity.name !== target.page) {
          throw new IdentityError('FORBIDDEN');
        }
        const blobKey = target.rev !== undefined
          ? entity.versions.find((version) => version.rev === target.rev)?.blobKey ?? null
          : entity.drafts.find((draft) => draft.draftId === target.draftId)?.blobKey ?? null;
        if (!blobKey) throw new IdentityError('FORBIDDEN');
        const contentProvider = projectProviders.find((one) => one.store === 'content');
        if (!contentProvider) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const store = new StoreCapabilityCore({ provider: contentProvider, mode: 'read' }, fetch.bind(globalThis));
        const res = await store.get(blobKey);
        if (!res.ok) {
          await res.body?.cancel();
          throw new IdentityError('FORBIDDEN');
        }
        const document = await res.json() as unknown;
        if (!document || typeof document !== 'object' || Array.isArray(document)) {
          throw new IdentityError('FORBIDDEN');
        }
        return document;
      }
      if (!opened.readPreview) throw new IdentityError('FORBIDDEN');
      return opened.readPreview(target, ownership);
    };
    return new RootMediaResources({
      database: config.database,
      projectId,
      storage: opened.storage,
      authority,
      continuations: new IdentityContinuations(new CurrentIdentity(sessions, sessions), current),
      reads: originalPass ? () => FixedCredentialStoreReadAuthority.bind(projectId, originalPass, verify(), current, readPrimary, new CurrentIdentity(sessions, sessions)) : undefined,
      preview: {
        grants: new MediaPreviewGrants(config.database, projectId, config.previewKey, { sourceKey: source.sourceKey, sourceGeneration: source.sourceGeneration }),
        read: readPreview,
      },
    });
  });
}

/** Physical availability probe: no identity I/O, mutation, or runtime enrollment. */
export async function portableRootMediaAvailable(
  projectId: string,
  config: Pick<IPortableMediaRuntime, 'database' | 'backend' | 'providers'>,
): Promise<boolean> {
  try {
    const source = await new SqlProjectResourceCatalogues(config.database).source(projectId);
    if (source.project.status !== 'active' || source.project.ready !== true || !source.sourceKey) return false;
    const binding = await new SqlMediaStorageBindings(config.database).byProject(projectId);
    if (!binding) return false;
    if (config.backend.available) return await config.backend.available(source, config.providers(source.project), binding);
    await config.backend.open(source, config.providers(source.project), binding);
    return true;
  } catch {
    return false;
  }
}
