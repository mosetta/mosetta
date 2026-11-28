import {
  FixedCredentialResourceAuthority,
  FixedCredentialStoreReadAuthority,
  MaterializedProjectAuthorization,
  requestScopedPermissions,
} from '@mosetta/host-platform/authorities';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import type { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import { CurrentIdentity, CurrentProjectAccess, IdentityContinuations } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import type { IPreviewTarget } from '@mosetta/server/previewToken';
import type { IStoreConnector } from '@mosetta/stores';
import {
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
import { MediaAuthError, MediaUnavailableError } from './errors';
import { RootMediaController } from './mediaController';
import { MediaPreviewDocumentReader } from './mediaPreviewDocumentReader';
import { MediaPreviewGrants } from './mediaPreviewGrants';
import { RootMediaResources } from './mediaResources';
import type { IMediaStorageBinding } from './storageModel';

export { MediaPreviewDocumentReader } from './mediaPreviewDocumentReader';
export type { IMediaPreviewDocumentReaderOptions } from './mediaPreviewDocumentReader';

export interface IMediaBackendOpen {
  readonly storage: IMediaStorageBinding;
  readonly readPreview?: (target: IPreviewTarget, ownership: IResourceOwnership) => Promise<unknown>;
}

/** Provider-agnostic storage port implemented by Cloudflare R2, S3/MinIO, or local storage adapters. */
export interface IMediaStorageBackend {
  open(
    source: IResourceCatalogueSource,
    providers: readonly IStoreConnector[],
    binding: IProjectMediaStorageBinding,
  ): Promise<IMediaBackendOpen>;
  available?(
    source: IResourceCatalogueSource,
    providers: readonly IStoreConnector[],
    binding: IProjectMediaStorageBinding,
  ): Promise<boolean>;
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

/** Portable per-event media runtime wiring over an injectable storage backend. */
export class PortableMediaRuntime {
  readonly #config: IPortableMediaRuntime;

  constructor(config: IPortableMediaRuntime) {
    this.#config = config;
  }

  createController(projectId: string, sourceAdmission?: IRootSourceAdmission): RootMediaController {
    const bound = sourceAdmission
      ? JSON.parse(JSON.stringify(sourceAdmission)) as IRootSourceAdmission
      : undefined;
    return new RootMediaController(projectId, (originalPass) => this.#openResources(projectId, originalPass, bound));
  }

  async #openResources(
    projectId: string,
    originalPass: string | null,
    bound?: IRootSourceAdmission,
  ): Promise<RootMediaResources> {
    const catalogues = new SqlProjectResourceCatalogues(this.#config.database);
    const source: IResourceCatalogueSource = await catalogues.source(projectId);
    if (!source.sourceKey || source.project.status !== 'active' || source.project.ready !== true) {
      throw new MediaUnavailableError('Project is not active or ready for media operations');
    }
    const binding = await new SqlMediaStorageBindings(this.#config.database).byProject(projectId);
    if (!binding) {
      throw new MediaUnavailableError('Project media storage binding is missing');
    }
    const projectProviders = this.#config.providers(source.project);
    const opened = await this.#config.backend.open(source, projectProviders, binding);
    // Public saved-reference redirects require neither verifier keys nor Root identity I/O.
    const sessions = new SqlIdentitySessions(this.#config.database);
    const people = new SqlRegistry(this.#config.database);
    const currentIdentity = new CurrentIdentity(sessions, sessions);
    const identity = originalPass ? this.#config.verifier() : null;
    const scopedPermissions = requestScopedPermissions(this.#config.permissions);
    const current = new CurrentProjectAccess(
      sessions,
      sessions,
      new MaterializedProjectAuthorization(catalogues, people, source.sourceKey, this.#config.providers, scopedPermissions),
      Date.now,
      identity?.ttlMs ?? 0,
    );
    const verify = (): AccessPassVerifier => {
      if (!identity) {
        throw MediaAuthError.invalidPass('Missing verifier for authenticated media request');
      }
      return identity.verifier;
    };
    const sourcePolicy = this.#createSourcePolicyGuard(bound);
    const readPrimary = this.#createReadGuard(sourcePolicy);
    const authority = originalPass
      ? new FixedCredentialResourceAuthority(
        originalPass,
        verify(),
        current,
        ({ ownership }) => ({ permission: 'content.read', scopeId: ownership.scopeId! }),
        sourcePolicy,
      ).authority
      : null;
    const previewReader = new MediaPreviewDocumentReader({
      database: this.#config.database,
      projectId,
      providers: projectProviders,
      fallbackRead: opened.readPreview,
    });
    return new RootMediaResources({
      database: this.#config.database,
      projectId,
      storage: opened.storage,
      authority,
      continuations: new IdentityContinuations(currentIdentity, current),
      reads: originalPass
        ? () => FixedCredentialStoreReadAuthority.bind(projectId, originalPass, verify(), current, readPrimary, currentIdentity)
        : undefined,
      preview: {
        grants: new MediaPreviewGrants({
          database: this.#config.database,
          projectId,
          secret: this.#config.previewKey,
          source: { sourceKey: source.sourceKey, sourceGeneration: source.sourceGeneration },
        }),
        read: (target, ownership) => previewReader.read(target, ownership),
      },
    });
  }

  #createSourcePolicyGuard(
    bound?: IRootSourceAdmission,
  ): (() => Promise<{ readonly slot: 'content' } & IRootSourceAdmission['seal']>) | undefined {
    if (!bound) return undefined;
    return async () => {
      if (bound.slot !== 'content' || !this.#config.sourcePolicy) {
        throw MediaAuthError.forbidden('Content source policy admission is unavailable');
      }
      await this.#config.sourcePolicy.check(bound);
      return { slot: bound.slot, ...bound.seal };
    };
  }

  #createReadGuard(
    sourcePolicy: (() => Promise<{ readonly slot: 'content' } & IRootSourceAdmission['seal']>) | undefined,
  ): Pick<SqlResourceReadGuard, 'lookup' | 'list' | 'confirm'> {
    const primary = new SqlResourceReadGuard(this.#config.database);
    if (!sourcePolicy) return primary;
    return {
      lookup: primary.lookup.bind(primary),
      list: primary.list.bind(primary),
      confirm: async (ownership: IResourceOwnership, check: IResourceAuthorityCheck) => (
        primary.confirm(ownership, { ...check, sourcePolicy: await sourcePolicy() })
      ),
    };
  }

  /** Physical availability probe: no identity I/O, mutation, or runtime enrollment. */
  static async isAvailable(
    projectId: string,
    config: Pick<IPortableMediaRuntime, 'database' | 'backend' | 'providers'>,
  ): Promise<boolean> {
    try {
      const source = await new SqlProjectResourceCatalogues(config.database).source(projectId);
      if (source.project.status !== 'active' || source.project.ready !== true || !source.sourceKey) {
        return false;
      }
      const binding = await new SqlMediaStorageBindings(config.database).byProject(projectId);
      if (!binding) return false;
      const projectProviders = config.providers(source.project);
      if (config.backend.available) {
        return await config.backend.available(source, projectProviders, binding);
      }
      await config.backend.open(source, projectProviders, binding);
      return true;
    } catch {
      // fallback: physical availability probe fails closed when storage or catalogue lookup throws
      return false;
    }
  }
}

/** @deprecated Use `new PortableMediaRuntime(config).createController(...)` instead. */
export function portableRootMediaController(
  projectId: string,
  config: IPortableMediaRuntime,
  sourceAdmission?: IRootSourceAdmission,
): RootMediaController {
  return new PortableMediaRuntime(config).createController(projectId, sourceAdmission);
}

/** @deprecated Use `PortableMediaRuntime.isAvailable(...)` instead. */
export function portableRootMediaAvailable(
  projectId: string,
  config: Pick<IPortableMediaRuntime, 'database' | 'backend' | 'providers'>,
): Promise<boolean> {
  return PortableMediaRuntime.isAvailable(projectId, config);
}
