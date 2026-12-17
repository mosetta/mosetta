import type {
  IMediaListInput,
  IMediaListResult,
  IMediaPublished,
  IMediaResourcePort,
  IMediaResourceTarget,
  IMediaSaved,
  IMediaUploadInput,
  IMediaUploadTicket,
} from '@mosetta/content/media';
import type { FixedCredentialStoreReadAuthority } from '@mosetta/host-platform/authorities';
import type { IdentityContinuations } from '@mosetta/identity';
import type { ISqlDatabase, ResourceReservationAuthority } from '@mosetta/tenancy';
import { MediaAccessWorkflow } from './mediaAccessWorkflow';
import type { IMediaPreviewAccess, IMediaReadInput } from './mediaAccessWorkflow';
import { MediaApproval } from './mediaApproval';
import { MediaLibrary } from './mediaLibrary';
import { MediaListWorkflow } from './mediaListWorkflow';
import { MediaResourceGate } from './mediaResourceGate';
import { MediaUploadWorkflow } from './mediaUploadWorkflow';
import type { IMediaThumbStore } from './mediaThumbStore';
import type { IMediaCompleteInput, IMediaShareInput } from './mediaValidation';
import type { IMediaStorageBinding } from './storageModel';

export interface IRootMediaInput {
  readonly database: ISqlDatabase;
  readonly projectId: string;
  readonly authority: ResourceReservationAuthority | null;
  readonly continuations: IdentityContinuations;
  readonly storage: IMediaStorageBinding;
  readonly reads?: () => Promise<FixedCredentialStoreReadAuthority>;
  readonly preview?: IMediaPreviewAccess;
  readonly readBlob?: (blobKey: string) => Promise<unknown>;
  readonly thumbs?: IMediaThumbStore | null;
  readonly now?: () => number;
}

/** Per-event Root only. Completion is personal; saved bytes and publication are project resources. */
export class RootMediaResources implements IMediaResourcePort {
  readonly #uploads: MediaUploadWorkflow;

  readonly #access: MediaAccessWorkflow;

  readonly #listing: MediaListWorkflow;

  readonly #approval: MediaApproval;

  readonly #library: MediaLibrary;

  constructor(input: IRootMediaInput) {
    const gate = new MediaResourceGate({
      database: input.database,
      projectId: input.projectId,
      authority: input.authority,
      continuations: input.continuations,
      storage: input.storage,
      now: input.now,
    });
    this.#approval = new MediaApproval(gate, input.reads, input.readBlob);
    this.#library = new MediaLibrary(gate, {
      reads: input.reads,
      readBlob: input.readBlob,
      thumbs: input.thumbs,
    });
    this.#uploads = new MediaUploadWorkflow(gate);
    this.#access = new MediaAccessWorkflow({
      gate,
      reads: input.reads,
      preview: input.preview,
      thumbs: input.thumbs,
    });
    this.#listing = new MediaListWorkflow({
      gate,
      reads: input.reads,
    });
  }

  issue(input: IMediaUploadInput): Promise<IMediaUploadTicket> {
    return this.#uploads.issue(input);
  }

  complete(input: IMediaCompleteInput): Promise<IMediaSaved> {
    return this.#uploads.complete(input);
  }

  publish(input: IMediaResourceTarget): Promise<IMediaPublished> {
    return this.#access.publish(input);
  }

  read(input: IMediaReadInput): Promise<Response> {
    return this.#access.read(input);
  }

  share(input: IMediaShareInput): Promise<{ readonly grant: string | null }> {
    return this.#access.share(input);
  }

  approval(input: Record<string, unknown>): ReturnType<MediaApproval['run']> {
    return this.#approval.run(input);
  }

  library(input: Record<string, unknown>): ReturnType<MediaLibrary['run']> {
    return this.#library.run(input);
  }

  list(input: IMediaListInput): Promise<IMediaListResult> {
    return this.#listing.list(input);
  }
}
