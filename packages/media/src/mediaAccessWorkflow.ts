import { mediaReferences } from '@mosetta/content/media';
import type { IMediaPublished, IMediaResourceTarget } from '@mosetta/content/media';
import { Errors } from '@mosetta/core';
import type { FixedCredentialStoreReadAuthority, IResourceReadLease } from '@mosetta/host-platform/authorities';
import { logTelemetry, safeErrorOf } from '@mosetta/host-platform/platform';
import { parsePreviewToken } from '@mosetta/server/previewToken';
import type { IPreviewTarget } from '@mosetta/server/previewToken';
import type { IResourceMutationIntent, IResourceOwnership } from '@mosetta/tenancy';
import { MediaAuthError, MediaIntegrityError, MediaRequestError, MediaUnavailableError } from './errors';
import type { IMediaSharedAsset, MediaPreviewGrants } from './mediaPreviewGrants';
import { MediaResourceGate } from './mediaResourceGate';
import { MediaValidator } from './mediaValidation';
import type { IMediaShareInput } from './mediaValidation';

export interface IMediaPreviewAccess {
  readonly grants: MediaPreviewGrants;
  read(target: IPreviewTarget, ownership: IResourceOwnership): Promise<unknown>;
}

export interface IMediaReadInput extends IMediaResourceTarget {
  readonly range?: string;
  readonly head?: boolean;
  readonly grant?: string;
}

export interface IMediaAccessWorkflowConfig {
  readonly gate: MediaResourceGate;
  readonly reads?: () => Promise<FixedCredentialStoreReadAuthority>;
  readonly preview?: IMediaPreviewAccess;
}

/** Handles saved-media publication, leased private/public reads, and preview-grant sharing. */
export class MediaAccessWorkflow {
  readonly #gate: MediaResourceGate;

  readonly #reads?: () => Promise<FixedCredentialStoreReadAuthority>;

  readonly #preview?: IMediaPreviewAccess;

  constructor(config: IMediaAccessWorkflowConfig) {
    this.#gate = config.gate;
    this.#reads = config.reads;
    this.#preview = config.preview;
  }

  async publish(input: IMediaResourceTarget): Promise<IMediaPublished> {
    const { asset, ownership } = await this.#gate.loadLiveTarget(input);
    const authority = this.#gate.requireAuthority();
    const operationId = crypto.randomUUID();
    const payloadDigest = await MediaResourceGate.digest({
      action: 'publish-media',
      projectId: asset.projectId,
      resourceId: asset.resourceId,
      incarnation: asset.incarnation,
      version: asset.savedVersion,
      sha256: asset.sha256,
      finalKey: asset.finalKey,
    });
    const intent: IResourceMutationIntent = {
      operationId,
      projectId: this.#gate.projectId,
      resourceId: asset.resourceId,
      incarnation: asset.incarnation,
      accessVersion: ownership.accessVersion,
      operation: 'publish',
      payloadDigest,
      recovery: { stagingRef: asset.savedKey },
    };
    // Fresh current publisher only: no original uploader, old grant or ticket deadline is consulted.
    let latestCheck = await this.#gate.authorize(authority, intent, ownership);
    const prior = await this.#gate.assets.publication(asset.projectId, asset.resourceId);
    if (prior?.state === 'published' && prior.incarnation === asset.incarnation) {
      return { url: prior.publicUrl };
    }
    const deadlineCheckpoint = (): void => {
      this.#gate.assertBinding(latestCheck);
    };
    const recheck = async (): Promise<void> => {
      latestCheck = await this.#gate.authorize(authority, intent, ownership);
    };
    try {
      const object = await this.#gate.storage.inspectSaved(asset, deadlineCheckpoint);
      MediaValidator.assertStoredBytesMatch(object, asset);
      if (object.version !== asset.savedVersion) {
        throw new MediaIntegrityError('Saved media object version changed before publication');
      }
      const copyDigest = await MediaResourceGate.digest({
        payloadDigest,
        sourceVersion: object.version,
        sha256: asset.sha256,
      });
      const publicUrl = this.#gate.storage.publicUrl(asset.finalKey);
      const copied = await this.#gate.storage.publish({ asset, source: object, copyDigest }, recheck);
      MediaValidator.assertStoredBytesMatch(copied, asset);
      const requestDigest = await MediaResourceGate.digest({
        action: 'publish-media-copy',
        copyDigest,
        finalKey: asset.finalKey,
        publicVersion: copied.version,
        sha256: asset.sha256,
      });
      this.#gate.assertBinding(latestCheck);
      const committed = await this.#gate.assets.publishDirect(latestCheck, {
        projectId: asset.projectId,
        resourceId: asset.resourceId,
        incarnation: asset.incarnation,
        accessVersion: ownership.accessVersion,
        savedVersion: asset.savedVersion,
        sha256: asset.sha256,
        operationId,
        copyDigest,
        publicUrl,
        publicVersion: copied.version,
        requestDigest,
      });
      if (!committed.ok) {
        throw MediaAuthError.forbidden('Media publication commit was rejected');
      }
      return { url: committed.publication.publicUrl };
    } catch (error) {
      logTelemetry('error', 'media.publish.error', {
        projectId: this.#gate.projectId,
        resourceId: asset.resourceId,
        operationId,
        error: safeErrorOf(error),
      });
      throw error;
    }
  }

  async read(input: IMediaReadInput): Promise<Response> {
    const { asset, ownership } = await this.#gate.loadLiveTarget({
      resourceId: input.resourceId,
      incarnation: input.incarnation,
    });
    const publication = await this.#gate.assets.publication(asset.projectId, asset.resourceId);
    if (publication?.state === 'published') {
      return new Response(null, {
        status: 302,
        headers: { location: publication.publicUrl, 'cache-control': 'public, max-age=60' },
      });
    }
    // Physical storage is an immutable lifetime project fact. Saved epochs are audit, not an ACL.
    if (asset.projectId !== this.#gate.storage.projectId) {
      throw new MediaUnavailableError('Media storage binding does not match asset project');
    }
    let lease: IResourceReadLease | null = null;
    if (input.grant && this.#preview) {
      lease = await this.#preview.grants.read(input.grant, asset, ownership);
    }
    if (!lease) {
      if (!this.#reads) {
        throw MediaAuthError.invalidPass('Private media read requires authentication or a preview grant');
      }
      lease = await (await this.#reads()).read(ownership);
    }
    return this.#gate.storage.read(asset, { range: input.range, head: input.head }, lease);
  }

  async share(input: IMediaShareInput): Promise<{ readonly grant: string | null }> {
    MediaValidator.assertShareInput(input, this.#gate.nowMs());
    const target = parsePreviewToken(input.previewToken);
    if (!target || !this.#preview) {
      throw new MediaRequestError('Preview token or preview reader is unavailable');
    }
    const authority = this.#gate.requireAuthority();
    const savedMedia = await this.#gate.database.prepare(
      'SELECT EXISTS(SELECT 1 FROM media_saved_resources WHERE project_id = ?) AS has_media',
    ).bind(this.#gate.projectId).first<{ readonly has_media: number }>();
    if (!savedMedia?.has_media) return { grant: null };

    const ownership = await this.#gate.ownership.lookup(
      this.#gate.projectId,
      target.kind,
      `${target.kind}/${target.page}`,
    );
    if (!ownership || ownership.scopeId === null || ownership.state !== 'live') {
      throw MediaAuthError.forbidden('Target preview document is missing or no longer live');
    }
    const intent = await this.#createShareIntent(ownership, input);
    const pageCheck = await this.#gate.authorize(authority, intent, ownership);
    const document = await this.#preview.read(target, ownership);
    const assets = await this.#collectSharedAssets(document, authority, intent);
    if (assets.length === 0) return { grant: null };

    this.#gate.assertBinding(pageCheck);
    const grant = await this.#preview.grants.issueDirect(
      pageCheck,
      {
        pageOwnership: ownership,
        previewToken: input.previewToken,
        expiresAtMs: input.expiresAtMs,
        assets,
      },
      () => this.#gate.assertBinding(pageCheck),
    );
    return { grant };
  }

  async #createShareIntent(
    ownership: IResourceOwnership,
    input: IMediaShareInput,
  ): Promise<IResourceMutationIntent> {
    const operationId = crypto.randomUUID();
    const commandDigest = await MediaResourceGate.digest({
      action: 'share-media',
      target: input.previewToken,
      expiresAtMs: input.expiresAtMs,
    });
    return {
      operationId,
      projectId: this.#gate.projectId,
      resourceId: ownership.resourceId,
      incarnation: ownership.incarnation,
      accessVersion: ownership.accessVersion,
      operation: 'metadata',
      payloadDigest: commandDigest,
      recovery: { payload: JSON.stringify({ previewToken: input.previewToken }) },
    };
  }

  async #collectSharedAssets(
    document: unknown,
    authority: ReturnType<MediaResourceGate['requireAuthority']>,
    intent: IResourceMutationIntent,
  ): Promise<readonly IMediaSharedAsset[]> {
    let referenced: ReturnType<typeof mediaReferences>;
    try {
      referenced = mediaReferences(document);
    } catch (error) {
      throw new MediaRequestError('Preview document contains malformed media references', {
        parentError: Errors.toError(error),
      });
    }
    const assets: IMediaSharedAsset[] = [];
    for (const reference of referenced) {
      const saved = await this.#gate.loadLiveTarget(reference);
      const publication = await this.#gate.assets.publication(saved.asset.projectId, saved.asset.resourceId);
      if (publication?.state === 'published') continue;
      await this.#gate.authorize(authority, {
        ...intent,
        resourceId: saved.ownership.resourceId,
        incarnation: saved.ownership.incarnation,
        accessVersion: saved.ownership.accessVersion,
      }, saved.ownership);
      assets.push({
        resourceId: saved.asset.resourceId,
        incarnation: saved.ownership.incarnation,
        accessVersion: saved.ownership.accessVersion,
        version: saved.asset.savedVersion,
        sha256: saved.asset.sha256,
      });
    }
    return assets;
  }
}
