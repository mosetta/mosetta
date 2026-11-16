import { StoreCapabilityCore } from '@mosetta/stores';
import type { ICapabilityGrant, IStoreCapability } from '@mosetta/stores';
import { PublishedContentCapability } from '@mosetta/content/publishedCapability';

/** One policy for RPC capabilities and the runner's in-process execution path. */
export function createStoreCapability(grant: ICapabilityGrant, fetchImpl?: typeof fetch): IStoreCapability {
  const raw = new StoreCapabilityCore(grant, fetchImpl);
  return grant.published && grant.provider.store === 'content' ? new PublishedContentCapability(raw) : raw;
}
