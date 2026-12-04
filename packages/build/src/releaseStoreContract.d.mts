interface IConditionalCodeStore {
  get(key: string): Promise<Response>;
  put(key: string, body: string, meta: { contentType: string; cacheControl: string; ifMatch?: string; ifNoneMatch?: '*' }): Promise<Response>;
}

export const RELEASE_STORE_CONTRACT_KEY: 'releases/bindings/contract/v1.json';
export const RELEASE_STORE_CONTRACT_BODY: string;
export const RELEASE_STORE_STALE_ETAG: string;
export function verifyReleaseStores(stores: Readonly<Record<'public' | 'private', IConditionalCodeStore>>): Promise<void>;
