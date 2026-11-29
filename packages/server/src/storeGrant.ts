import { ClosedStoreCapability, FactoryPublishedCapability, ManagedStoreReadCapability, MaterializedAssetCapability, PreviewReadCapability } from './storeBoundary';
import type { IManagedStoreReadPort, IMaterializedStoreAsset } from './storeBoundary';
import { CapabilityError, StoreCapabilityCore } from '@mosetta/stores';
import type { ICapabilityGrant, IStoreCapability } from '@mosetta/stores';
import { previewTokenFromRequest } from './internal/httpHelpers';
import { parsePreviewToken, previewDocPath } from './previewToken';
import type { IPreviewReadView } from './previewGrant';
import type { TStoreView } from './factory/shared';

/** Selected by the trusted runner, never by an action's JSON or a module's store call. */
export interface IHostStoreGrant extends ICapabilityGrant {
  readonly view: TStoreView;
  readonly previewKey?: string;
  readonly previewRead?: IPreviewReadView;
  readonly managedRead?: IManagedStoreReadPort;
  readonly assets?: readonly IMaterializedStoreAsset[];
}

export function storeGrantFor(
  ...args: [
    grant: ICapabilityGrant,
    request: Request,
    view: TStoreView,
    assets?: readonly IMaterializedStoreAsset[],
    managedRead?: IManagedStoreReadPort,
    previewRead?: IPreviewReadView,
  ]
): IHostStoreGrant {
  const [grant, request, view, assets = [], managedRead, previewRead] = args;
  const selected = previewTokenFromRequest(request);
  const target = previewRead && selected ? parsePreviewToken(selected) : null;
  return {
    provider: grant.provider,
    mode: grant.mode,
    ...(grant.published ? { published: true } : {}),
    view,
    assets,
    ...(previewRead ? { previewRead } : {}),
    ...(managedRead ? { managedRead } : {}),
    ...(target ? { previewKey: previewDocPath(target) } : {}),
  };
}

/** One policy for RPC capabilities and the runner's in-process execution path. */
export function createStoreCapability(grant: IHostStoreGrant, fetchImpl?: typeof fetch): IStoreCapability {
  const raw = new StoreCapabilityCore(grant, fetchImpl);
  if (['public-code', 'private-code'].includes(grant.provider.store)) return new MaterializedAssetCapability(grant, grant.assets ?? [], fetchImpl);
  if (grant.provider.store !== 'content') return raw;
  if (!['action', 'public', 'preview'].includes(grant.view)) throw new CapabilityError('Missing content access context');
  if (grant.published || grant.view === 'public') return new FactoryPublishedCapability(raw);
  const managed = grant.managedRead ? new ManagedStoreReadCapability(grant.managedRead, grant) : null;
  if (grant.previewKey && grant.previewRead) {
    return new PreviewReadCapability({
      raw,
      grant,
      selected: grant.previewKey,
      view: grant.previewRead,
      fallback: grant.view === 'action' ? managed : null,
    });
  }
  if (grant.view === 'preview') return new FactoryPublishedCapability(raw);
  return managed ?? new ClosedStoreCapability();
}
