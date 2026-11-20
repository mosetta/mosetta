import type { IMediaUploadTicket } from '@mosetta/content/media';
import type { IMediaTicketRecord } from '@mosetta/tenancy';
import type { IMediaSavedRecord } from '@mosetta/tenancy';
import type { IResourceReadLease } from '@mosetta/host-platform/authorities';
export interface IMediaStoredBytes {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
  readonly md5?: string;
}
export interface IMediaRequestDescriptor {
  readonly method: string;
  readonly address: string;
  readonly headers: readonly (readonly [
    string,
    string,
  ])[];
  readonly bodyDigest: string;
}
export interface IMediaIoResult<T> {
  readonly value: T;
  readonly requestDigest: string;
}
/** Trusted local Root gate, after all async request preparation, never part of public env/JSON. */
export interface IMediaExecutionIo {
  execute<T>(stepId: string, logicalDigest: string, requests: readonly IMediaRequestDescriptor[], send: (checkpoint: () => void) => Promise<T>): Promise<IMediaIoResult<T>>;
}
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
  inspectStage(ticket: IMediaTicketRecord, io: IMediaExecutionIo): Promise<IMediaStoredBytes>;
  save(plan: IMediaSaveCopy, io: IMediaExecutionIo): Promise<IMediaIoResult<IMediaStoredBytes>>;
  inspectSaved(asset: IMediaSavedRecord, io: IMediaExecutionIo): Promise<IMediaStoredBytes>;
  publish(plan: IMediaPublishCopy, io: IMediaExecutionIo): Promise<IMediaIoResult<IMediaStoredBytes>>;
  read(asset: IMediaSavedRecord, options: {
    readonly range?: string;
    readonly head?: boolean;
  }, lease: IResourceReadLease): Promise<Response>;
  publicUrl(finalKey: string): string;
}
