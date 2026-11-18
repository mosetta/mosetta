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
export interface IMediaCompletionRecord {
  readonly ticketDigest: string;
  readonly operationId: string;
  readonly sourceVersion: string;
  readonly savedKey: string;
  readonly sourceMd5: string | null;
  readonly copyDigest: string;
  readonly savedVersion: string | null;
  readonly requestDigest: string | null;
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
