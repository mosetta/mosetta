import type { IMediaUploadTicket } from '@mosetta/content/media';
import type { IResourceReadLease } from '@mosetta/host-platform/authorities';
import type { IMediaSavedRecord, IMediaTicketRecord } from '@mosetta/tenancy';
import { MediaIntegrityError } from './errors';

export interface IMediaStoredBytes {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
  readonly md5?: string;
}

export type TMediaCheckpoint = () => void | Promise<void>;

export type TExpiredMediaUpload = Pick<IMediaTicketRecord, 'projectId' | 'resourceId' | 'incarnation' | 'sha256' | 'stagingKey'>;

export function expiredUploadKeys(projectId: string, ticket: TExpiredMediaUpload, unclaimed: boolean): string[] {
  const suffix = `${encodeURIComponent(projectId)}/${ticket.resourceId}/${ticket.incarnation}`;
  if (ticket.projectId !== projectId || !/^[\w-]+$/.test(ticket.resourceId) || !/^[\w-]+$/.test(ticket.incarnation)
    || !/^[a-f0-9]{64}$/.test(ticket.sha256) || ticket.stagingKey !== `staging/${suffix}`) {
    throw new MediaIntegrityError('Expired media upload does not match storage binding');
  }
  return unclaimed ? [ticket.stagingKey, `saved/${suffix}/${ticket.sha256}`] : [ticket.stagingKey];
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
  /** Commit or verify the durable public release after checking the source and immediately before the PUT. */
  readonly beforePublicWrite: TMediaCheckpoint;
}

export interface IMediaStorageReadOptions {
  readonly range?: string;
  readonly head?: boolean;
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
  discardExpired(ticket: TExpiredMediaUpload, unclaimed: boolean): Promise<void>;
  save(plan: IMediaSaveCopy, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes>;
  inspectSaved(asset: IMediaSavedRecord, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes>;
  publish(plan: IMediaPublishCopy, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes>;
  read(asset: IMediaSavedRecord, options: IMediaStorageReadOptions, lease: IResourceReadLease): Promise<Response>;
  publicUrl(finalKey: string): string;
}
