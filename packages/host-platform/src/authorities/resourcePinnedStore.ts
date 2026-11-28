import { IdentityError } from '@mosetta/identity';
import { CapabilityError, ConnectorHandle, safeStoreKey, StoreCapabilityCore, tileHostOf } from '@mosetta/stores';
import type { ICapabilityGrant, IListedObject, IPutMeta, IStoreCapability, IStoreConnector } from '@mosetta/stores';
import { PublishedContentCapability } from '@mosetta/content/publishedCapability';
import { PreviewContentCapability } from '@mosetta/content/previewCapability';
import type { IResourceReadLease } from './resourceReadAuthority';

const missing = (): Response => new Response(null, { status: 404 });

export interface ISourcePinnedStoreAsset {
  readonly providerKey: string;
  readonly store: 'public-code' | 'private-code';
  readonly key: string;
  readonly sourceUrl: string;
  readonly integrity: string;
}

/** Root source/materialization policy only. A JSON list without the private source lease is not authority. */
export interface ISourcePinnedStoreAssets {
  readonly entries: readonly ISourcePinnedStoreAsset[];
  admit(asset: ISourcePinnedStoreAsset, provider: IStoreConnector): Promise<IResourceReadLease>;
}

/** Code stores expose only individually declared immutable assets, never working sources or writes. */
export class SourcePinnedStoreCapability implements IStoreCapability {
  readonly #grant: ICapabilityGrant;

  readonly #assets: ISourcePinnedStoreAssets | null;

  readonly #fetchImpl: typeof fetch;

  constructor(grant: ICapabilityGrant, assets: ISourcePinnedStoreAssets | null, fetchImpl: typeof fetch) {
    if (!['public-code', 'private-code'].includes(grant.provider.store) || grant.provider.connector.transport === 'capability') throw new IdentityError('INVALID_CONFIG');
    this.#grant = grant;
    this.#assets = assets;
    this.#fetchImpl = fetchImpl.bind(globalThis);
  }

  async get(key: string): Promise<Response> {
    safeStoreKey(key);
    const sourceUrl = new ConnectorHandle(this.#grant.provider, this.#fetchImpl).urlFor(key);
    const pin = key.startsWith('modules/') ? this.#assets?.entries.find((one) => one.key === key
      && one.providerKey === tileHostOf(this.#grant.provider) && one.store === this.#grant.provider.store && one.sourceUrl === sourceUrl
      && /^sha256-[A-Za-z0-9+/]{43}=$/.test(one.integrity)) : null;
    if (!pin || !this.#assets) return missing();
    const lease = await this.#assets.admit(Object.freeze({ ...pin }), this.#grant.provider);
    const raw = new StoreCapabilityCore({ ...this.#grant, mode: 'read' }, async (input, init) => {
      await lease.confirm();
      lease.checkpoint();
      return this.#fetchImpl(input, init);
    });
    const response = await raw.get(key);
    if (!response.ok) return response;
    const bytes = await response.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const actual = 'sha256-' + btoa(String.fromCharCode(...digest));
    if (actual !== pin.integrity) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return new Response(bytes, response);
  }

  conditionalGet(key: string, _etag: string | null): Promise<Response> {
    return this.get(key);
  }

  list(_prefix: string): Promise<IListedObject[]> {
    return Promise.resolve([]);
  }

  put(_key: string, _body: string | Uint8Array, _meta?: IPutMeta): Promise<Response> {
    throw new CapabilityError('Code changes require the code API');
  }

  delete(_key: string): Promise<Response> {
    throw new CapabilityError('Code changes require the code API');
  }
}

/** Public projections keep their existing identity-free path. Invoke private builders only for actions. */
export function publicResourceStoreCapability(
  ...args: [grant: ICapabilityGrant, view: 'public' | 'preview', fetchImpl: typeof fetch, previewKey?: string]
): IStoreCapability {
  const [grant, view, fetchImpl, previewKey] = args;
  if (grant.provider.store !== 'content') throw new IdentityError('INVALID_CONFIG');
  const raw = new StoreCapabilityCore({ ...grant, mode: 'read' }, fetchImpl);
  return !grant.published && view === 'preview' && previewKey ? new PreviewContentCapability(raw, previewKey) : new PublishedContentCapability(raw);
}
