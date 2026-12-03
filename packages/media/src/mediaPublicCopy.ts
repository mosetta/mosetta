import type { IMediaPublicationRecord32, IMediaSavedRecord, SqlMediaResources } from '@mosetta/tenancy';
import { MediaIntegrityError, MediaUnavailableError } from './errors';
import { MediaResourceGate } from './mediaResourceGate';
import { MediaValidator } from './mediaValidation';
import type { IMediaStorageBinding, IMediaStoredBytes, TMediaCheckpoint } from './storageModel';

interface IPublicCopyOptions {
  asset: IMediaSavedRecord;
  source: IMediaStoredBytes;
  copyDigest: string;
  checkpoint: TMediaCheckpoint;
  authorize: () => Promise<IMediaPublicationRecord32>;
}

export async function publishMediaCopy(storage: IMediaStorageBinding, ledger: SqlMediaResources, options: IPublicCopyOptions): Promise<string> {
  const { asset, source, copyDigest, checkpoint, authorize } = options;
  const approval: { plan?: IMediaPublicationRecord32 } = {};
  const copied = await storage.publish({
    asset, source, copyDigest, beforePublicWrite: async () => {
      approval.plan = await authorize();
    },
  }, checkpoint);
  if (!approval.plan) throw new MediaUnavailableError('Missing public release decision');
  MediaValidator.assertStoredBytesMatch(copied, asset);
  const digest = await MediaResourceGate.digest({
    action: 'publish-media-copy', copyDigest, finalKey: asset.finalKey, publicVersion: copied.version, sha256: asset.sha256,
  });
  await ledger.finishPublication(approval.plan, copied.version, digest);
  return approval.plan.publicUrl;
}

export async function resumeMediaPublication(storage: IMediaStorageBinding, ledger: SqlMediaResources, plan: IMediaPublicationRecord32): Promise<string> {
  const asset = await ledger.saved(plan.projectId, plan.resourceId);
  if (!asset || storage.projectId !== plan.projectId || asset.incarnation !== plan.incarnation
    || storage.publicUrl(asset.finalKey) !== plan.publicUrl) throw new MediaUnavailableError('Public release no longer matches saved media');
  const checkpoint = async () => {
    const current = await ledger.publication(plan.projectId, plan.resourceId);
    if (!current || current.operationId !== plan.operationId || current.copyDigest !== plan.copyDigest) {
      throw new MediaUnavailableError('Public release is no longer available');
    }
    return current;
  };
  const source = await storage.inspectSaved(asset, () => undefined);
  MediaValidator.assertStoredBytesMatch(source, asset);
  if (source.version !== asset.savedVersion) throw new MediaIntegrityError('Saved media version changed after release');
  return publishMediaCopy(storage, ledger, { asset, source, copyDigest: plan.copyDigest, checkpoint: () => undefined, authorize: checkpoint });
}
