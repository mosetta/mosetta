import { CapabilityError, StoreCapabilityCore } from '@mosetta/stores';
import type { ICapabilityGrant, IStoreCapability } from '@mosetta/stores';
import { PublishedContentCapability } from '@mosetta/content/publishedCapability';
import { PreviewContentCapability } from '@mosetta/content/previewCapability';
import { parsePreviewToken, previewDocPath } from './previewToken';
import type { TStoreView } from './factory/shared';

/** Selected by the trusted runner, never by an action's JSON or a module's store call. */
export interface IHostStoreGrant extends ICapabilityGrant {
  readonly view: TStoreView;
  readonly previewKey?: string;
}

export function storeGrantFor(grant: ICapabilityGrant, request: Request, view: TStoreView): IHostStoreGrant {
  const target = view === 'preview' ? parsePreviewToken(new URL(request.url).searchParams.get('previewToken') ?? '') : null;
  return {
    provider: grant.provider, mode: grant.mode, ...(grant.published ? { published: true } : {}),
    view, ...(target ? { previewKey: previewDocPath(target) } : {}),
  };
}

/** One policy for RPC capabilities and the runner's in-process execution path. */
export function createStoreCapability(grant: IHostStoreGrant, fetchImpl?: typeof fetch): IStoreCapability {
  const raw = new StoreCapabilityCore(grant, fetchImpl);
  if (grant.provider.store !== 'content') return raw;
  if (!['action', 'public', 'preview'].includes(grant.view)) throw new CapabilityError('Missing content access context');
  if (grant.published || grant.view === 'public') return new PublishedContentCapability(raw);
  if (grant.view === 'preview') return grant.previewKey ? new PreviewContentCapability(raw, grant.previewKey) : new PublishedContentCapability(raw);
  return raw;
}
