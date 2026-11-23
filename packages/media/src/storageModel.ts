import type { IMediaUploadTicket } from '@mosetta/content/media';
import type { IMediaTicketRecord, IMediaSavedRecord } from '@mosetta/tenancy';
import type { IResourceReadLease } from '@mosetta/host-platform/authorities';

export interface IMediaStoredBytes {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
  readonly md5?: string;
}

export type TMediaCheckpoint = () => void | Promise<void>;

export interface IMediaSaveCopy {
  readonly ticket: IMediaTicketRecord;
  readonly source: IMediaStoredBytes;
  readonly savedKey: string;
  readonly copyDigest: string;
}

export interface IMediaPublishCopy {
  readonly asset: IMediaSavedRecord;
  readonly source: IMediaStoredBytes;
  readonly copyDigest: string;
}

/** One primary project/source snapshot; callers cannot choose stores, keys, credentials or bytes. */
export interface IMediaStorageBinding {
  readonly projectId: string;
  readonly bindingId: string;
  readonly physicalFingerprint: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  issue(ticket: IMediaTicketRecord, checkpoint: () => void): Promise<IMediaUploadTicket['upload']>;
  inspectStage(ticket: IMediaTicketRecord, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes>;
  save(plan: IMediaSaveCopy, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes>;
  inspectSaved(asset: IMediaSavedRecord, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes>;
  publish(plan: IMediaPublishCopy, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes>;
  read(asset: IMediaSavedRecord, options: {
    readonly range?: string;
    readonly head?: boolean;
  }, lease: IResourceReadLease): Promise<Response>;
  publicUrl(finalKey: string): string;
}
