import type { IPreviewTarget } from '@mosetta/server/previewToken';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IResourceOwnership, ISqlDatabase } from '@mosetta/tenancy';
import { MediaAuthError, MediaUnavailableError } from './errors';

export interface IMediaPreviewDocumentReaderOptions {
  readonly database: ISqlDatabase;
  readonly projectId: string;
  readonly providers: readonly IStoreConnector[];
  readonly fallbackRead?: (target: IPreviewTarget, ownership: IResourceOwnership) => Promise<unknown>;
}

/** Reads preview documents via SQL content manifests, falling back to storage-backend preview readers. */
export class MediaPreviewDocumentReader {
  readonly #options: IMediaPreviewDocumentReaderOptions;

  constructor(options: IMediaPreviewDocumentReaderOptions) {
    this.#options = options;
  }

  async read(target: IPreviewTarget, ownership: IResourceOwnership): Promise<unknown> {
    const manifests = new SqlContentManifest(this.#options.database);
    const entity = await manifests.readEntityById(this.#options.projectId, ownership.resourceId);
    if (!entity) {
      if (!this.#options.fallbackRead) {
        throw MediaAuthError.forbidden('Preview document is not available');
      }
      return this.#options.fallbackRead(target, ownership);
    }
    this.#assertEntityMatches(entity, target, ownership);
    const blobKey = this.#selectBlobKey(entity, target);
    return this.readBlobDocument(blobKey);
  }

  #assertEntityMatches(
    entity: NonNullable<Awaited<ReturnType<SqlContentManifest['readEntityById']>>>,
    target: IPreviewTarget,
    ownership: IResourceOwnership,
  ): void {
    const matches = !entity.deleted
      && entity.ownership.state === 'live'
      && entity.ownership.incarnation === ownership.incarnation
      && entity.ownership.accessVersion === ownership.accessVersion
      && entity.kind === target.kind
      && entity.name === target.page;
    if (!matches) {
      throw MediaAuthError.forbidden('Preview entity ownership does not match target');
    }
  }

  #selectBlobKey(
    entity: NonNullable<Awaited<ReturnType<SqlContentManifest['readEntityById']>>>,
    target: IPreviewTarget,
  ): string {
    const blobKey = target.rev !== undefined
      ? entity.versions.find((version) => version.rev === target.rev)?.blobKey ?? null
      : entity.drafts.find((draft) => draft.draftId === target.draftId)?.blobKey ?? null;
    if (!blobKey) {
      throw MediaAuthError.forbidden('Preview revision or draft blob does not exist');
    }
    return blobKey;
  }

  async readBlobDocument(blobKey: string, allowMissing = false): Promise<unknown> {
    const contentProvider = this.#options.providers.find((one) => one.store === 'content');
    if (!contentProvider) {
      throw new MediaUnavailableError('Project content provider is not configured');
    }
    const store = new StoreCapabilityCore({ provider: contentProvider, mode: 'read' }, fetch.bind(globalThis));
    const res = await store.get(blobKey);
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 404 && allowMissing) return null;
      throw MediaAuthError.forbidden('Failed to read preview document blob');
    }
    const document = await res.json() as unknown;
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      throw MediaAuthError.forbidden('Preview document payload is not a JSON object');
    }
    return document;
  }
}
