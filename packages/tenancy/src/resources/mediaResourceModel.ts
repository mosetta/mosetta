import type { IMediaTicketRecord } from './sqlMediaUploads';

/** Root-owned persisted metadata; no raw bearer or storage credentials. */
export interface IMediaSavedRecord {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly completionOperationId: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  readonly savedKey: string;
  readonly savedVersion: string;
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
  readonly md5: string | null;
  readonly finalKey: string;
}

export interface IMediaPublicationRecord32 {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly operationId: string;
  readonly copyDigest: string;
  readonly publicUrl: string;
  readonly publicVersion: string | null;
  readonly requestDigest: string | null;
  readonly state: 'sealed' | 'published';
}

export interface IMediaCompleteDirectInput {
  readonly ticket: IMediaTicketRecord;
  readonly savedKey: string;
  readonly savedVersion: string;
  readonly md5: string | null;
}

export type TMediaCompleteDirectResult = { readonly ok: true; readonly asset: IMediaSavedRecord; readonly repeated: boolean }
  | { readonly ok: false; readonly code: 'FORBIDDEN' | 'CONFLICT' };

export interface IMediaPublishDirectInput {
  readonly projectId: string;
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly savedVersion: string;
  readonly sha256: string;
  readonly operationId: string;
  readonly copyDigest: string;
  readonly publicUrl: string;
  readonly publicVersion: string;
  readonly requestDigest: string;
}

export type TMediaPublishDirectResult = { readonly ok: true; readonly publication: IMediaPublicationRecord32; readonly repeated: boolean }
  | { readonly ok: false; readonly code: 'FORBIDDEN' | 'CONFLICT' };
