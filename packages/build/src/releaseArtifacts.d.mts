export type TReleaseSide = 'public' | 'private';
export interface IReleaseArtifactBinding {
  readonly version: 1;
  readonly public: Readonly<Record<string, string>>;
  readonly private: Readonly<Record<string, string>>;
}
interface IReleaseArtifactStore {
  get(key: string): Promise<Response>;
  put(key: string, body: string, meta: { readonly contentType: string; readonly ifNoneMatch: '*' }): Promise<Response>;
}

export class ReleaseRefused extends Error {
  constructor(message: string, conflicts?: readonly unknown[]);
  readonly conflicts: readonly unknown[];
}

export const RELEASE_BINDINGS_PREFIX: 'releases/bindings/';
export const RELEASE_SIDES: readonly TReleaseSide[];
export function releaseArtifactBindingKey(side: TReleaseSide, key: string): string | null;
export function releaseManifestOfBinding(key: string): string | null;
export function isReleaseArtifactBindingKey(key: string): boolean;
export function releaseArtifactHash(body: string | Uint8Array): Promise<string>;
export function parseReleaseArtifactBinding(key: string, value: unknown): IReleaseArtifactBinding | null;
export function putAll<T>(keys: readonly T[], write: (key: T) => Promise<void>, concurrency: number): Promise<number>;
export function bindArtifacts(
  stores: Readonly<Record<TReleaseSide, IReleaseArtifactStore>>,
  artifacts: Readonly<Record<TReleaseSide, ReadonlyMap<string, string | Uint8Array>>>,
  concurrency: number,
): Promise<Record<TReleaseSide, Set<string>>>;
