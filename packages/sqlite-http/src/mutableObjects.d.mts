import type { ISqlDatabase } from './types';

export interface IMutableObject {
  readonly body: Uint8Array<ArrayBuffer> | null;
  readonly etag: string | null;
  readonly contentType: string | null;
  readonly cacheControl: string | null;
}

export type TReadLegacyObject = () => Promise<Response>;

export interface IMutableObjectWrite {
  readonly body: Uint8Array<ArrayBuffer> | null;
  readonly ifMatch: string | null;
  readonly ifNoneMatch: string | null;
  readonly contentType: string | null;
  readonly cacheControl: string | null;
}

export function mutableObjectResponse(object: IMutableObject, request: Request): Response;

export class SqlMutableObjects {
  constructor(database: Pick<ISqlDatabase, 'prepare'>);
  ready(): Promise<{ meta: { changes?: number } }>;
  read(bucket: string, key: string, fetchLegacy: TReadLegacyObject): Promise<IMutableObject>;
  write(bucket: string, key: string, data: IMutableObjectWrite, fetchLegacy: TReadLegacyObject): Promise<IMutableObject | null>;
}
