import { CapabilityError, safeStoreKey } from '@mosetta/stores';
import type { IStoreCapability, IListedObject } from '@mosetta/stores';
import { parseContentPath } from './policy';
import { PublishedContentCapability } from './publishedCapability';

/** A preview adds exactly one selected document to the ordinary published content view. */
export class PreviewContentCapability extends PublishedContentCapability {
  readonly #raw: IStoreCapability;

  readonly #key: string;

  constructor(store: IStoreCapability, key: string) {
    super(store);
    safeStoreKey(key);
    const target = parseContentPath(key);
    if (target?.kind !== 'draft' && target?.kind !== 'version') throw new CapabilityError('A preview grants one draft or revision document');
    if (target.kind === 'version' && !Number.isSafeInteger(target.rev)) throw new CapabilityError('A preview revision must be a safe integer');
    this.#raw = store;
    this.#key = key;
  }

  override get(key: string): Promise<Response> {
    safeStoreKey(key);
    return key === this.#key ? this.#raw.get(key) : super.get(key);
  }

  override conditionalGet(key: string, etag: string | null): Promise<Response> {
    safeStoreKey(key);
    return key === this.#key ? this.#raw.conditionalGet(key, etag) : super.conditionalGet(key, etag);
  }

  override async list(prefix: string): Promise<IListedObject[]> {
    const published = await super.list(prefix);
    if (!this.#key.startsWith(prefix) || published.some(({ key }) => key === this.#key)) return published;
    // A prefix on the exact key may return similarly named objects: only equality grants one.
    const selected = (await this.#raw.list(this.#key)).filter(({ key }) => key === this.#key);
    return [...published, ...selected];
  }
}
