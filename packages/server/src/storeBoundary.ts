import { PublishedContentCapability } from '@mosetta/content/publishedCapability';
import { PUBLISHED_PREFIX, parsePublishedKey } from '@mosetta/content/paths';
import type { IPreviewReadView } from './previewGrant';
import { CapabilityError, ConnectorHandle, safeStoreKey, StoreCapabilityCore, tileHostOf } from '@mosetta/stores';
import type { ICapabilityGrant, IListedObject, IPutMeta, IStoreCapability } from '@mosetta/stores';

/** Data produced by the trusted composer from the bytes admitted to this exact isolate. */
export interface IMaterializedStoreAsset {
  readonly providerKey: string;
  readonly store: 'public-code' | 'private-code';
  readonly key: string;
  readonly sourceUrl: string;
  readonly integrity: string;
}

/** A private native Fetcher. Credentials, registry and source leases remain behind this port. */
export interface IManagedStoreReadPort { fetch(request: Request): Promise<Response> }

export class ClosedStoreCapability implements IStoreCapability {
  get(_key: string): Promise<Response> {
    return Promise.resolve(new Response(null, { status: 404 }));
  }

  conditionalGet(key: string, _etag: string | null): Promise<Response> {
    return this.get(key);
  }

  list(_prefix: string): Promise<IListedObject[]> {
    return Promise.resolve([]);
  }

  put(_key: string, _body: string | Uint8Array, _meta?: IPutMeta): Promise<Response> {
    throw new CapabilityError('Managed writes require a typed Root executor');
  }

  delete(_key: string): Promise<Response> {
    throw new CapabilityError('Managed writes require a typed Root executor');
  }
}

/** Only the host's private invocation props can supply this port; no request field selects it. */
export class ManagedStoreReadCapability extends ClosedStoreCapability {
  readonly #port: IManagedStoreReadPort;

  readonly #providerKey: string;

  constructor(port: IManagedStoreReadPort, grant: ICapabilityGrant) {
    super(); this.#port = port; this.#providerKey = tileHostOf(grant.provider);
  }

  override get(key: string): Promise<Response> {
    return this.conditionalGet(key, null);
  }

  override conditionalGet(key: string, etag: string | null): Promise<Response> {
    safeStoreKey(key);
    return this.#port.fetch(new Request('https://managed-store.internal/get', { method: 'POST', body: JSON.stringify({ providerKey: this.#providerKey, key, etag }) }));
  }

  override async list(prefix: string): Promise<IListedObject[]> {
    safeStoreKey(prefix, { allowEmpty: true, allowTrailingSlash: true });
    const response = await this.#port.fetch(new Request('https://managed-store.internal/list', { method: 'POST', body: JSON.stringify({ providerKey: this.#providerKey, prefix }) }));
    if (!response.ok) throw new CapabilityError('Managed content read unavailable');
    return response.json() as Promise<IListedObject[]>;
  }
}

/** Exact, composition-owned immutable bytes, available to SSR and visitors without identity I/O. */
export class MaterializedAssetCapability extends ClosedStoreCapability {
  readonly #grant: ICapabilityGrant;

  readonly #assets: readonly IMaterializedStoreAsset[];

  readonly #fetchImpl: typeof fetch;

  constructor(grant: ICapabilityGrant, assets: readonly IMaterializedStoreAsset[], fetchImpl: typeof fetch = fetch) {
    super(); this.#grant = grant; this.#assets = assets.map((one) => Object.freeze({ ...one })); this.#fetchImpl = fetchImpl;
  }

  override async get(key: string): Promise<Response> {
    safeStoreKey(key);
    const sourceUrl = new ConnectorHandle(this.#grant.provider, this.#fetchImpl).urlFor(key);
    const pin = key.startsWith('modules/') ? this.#assets.find((one) => one.key === key && one.sourceUrl === sourceUrl
      && one.providerKey === tileHostOf(this.#grant.provider) && one.store === this.#grant.provider.store
      && /^sha256-[A-Za-z0-9+/]{43}=$/.test(one.integrity)) : null;
    if (!pin) return new Response(null, { status: 404 });
    const response = await new StoreCapabilityCore({ ...this.#grant, mode: 'read' }, this.#fetchImpl).get(key);
    if (!response.ok) return response;
    const bytes = await response.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if ('sha256-' + btoa(String.fromCharCode(...digest)) !== pin.integrity) throw new CapabilityError('Materialized asset integrity mismatch');
    return new Response(bytes, response);
  }
}


/** Known public route-marker listing is needed by the Factory's public routing pre-read. */
export class FactoryPublishedCapability extends PublishedContentCapability {
  readonly #raw: IStoreCapability;

  constructor(raw: IStoreCapability) {
    super(raw); this.#raw = raw;
  }

  override async list(prefix: string): Promise<IListedObject[]> {
    if (prefix !== PUBLISHED_PREFIX) return super.list(prefix);
    return (await this.#raw.list(prefix)).filter((one) => parsePublishedKey(one.key.slice(prefix.length)) !== null);
  }
}

/** A technical preview is one sealed saved target, not an alternate identity/Owner credential. */
export class PreviewReadCapability extends FactoryPublishedCapability {
  readonly #private: ManagedStoreReadCapability;

  readonly #selected: string;

  readonly #fallback: IStoreCapability | null;

  constructor(raw: IStoreCapability, grant: ICapabilityGrant, selected: string, view: IPreviewReadView, fallback: IStoreCapability | null = null) {
    super(raw); this.#private = new ManagedStoreReadCapability(view.reader, grant); this.#selected = selected; this.#fallback = fallback;
  }

  override get(key: string): Promise<Response> {
    safeStoreKey(key); return key === this.#selected ? this.#private.get(key) : this.#fallback ? this.#fallback.get(key) : super.get(key);
  }

  override conditionalGet(key: string, etag: string | null): Promise<Response> {
    safeStoreKey(key); return key === this.#selected ? this.#private.conditionalGet(key, etag) : this.#fallback ? this.#fallback.conditionalGet(key, etag) : super.conditionalGet(key, etag);
  }

  override async list(prefix: string): Promise<IListedObject[]> {
    const entries = this.#fallback ? await this.#fallback.list(prefix) : await super.list(prefix);
    if (!this.#selected.startsWith(prefix)) return entries;
    const held = (await this.#private.list(this.#selected)).filter((one) => one.key === this.#selected);
    return [...entries.filter((one) => one.key !== this.#selected), ...held];
  }
}
