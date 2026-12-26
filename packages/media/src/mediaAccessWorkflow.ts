import { mediaReferences } from '@mosetta/content/media';
import type { IMediaPublished, IMediaResourceTarget } from '@mosetta/content/media';
import { Errors } from '@mosetta/core';
import type { FixedCredentialStoreReadAuthority, IResourceReadLease } from '@mosetta/host-platform/authorities';
import { logTelemetry, safeErrorOf } from '@mosetta/host-platform/platform';
import { parsePreviewToken } from '@mosetta/server/previewToken';
import type { IPreviewTarget } from '@mosetta/server/previewToken';
import { SqlMediaLibrary } from '@mosetta/tenancy';
import type { IResourceAuthorityCheck, IResourceMutationIntent, IResourceOwnership } from '@mosetta/tenancy';
import { MediaAuthError, MediaIntegrityError, MediaRequestError, MediaUnavailableError } from './errors';
import type { IMediaSharedAsset, MediaPreviewGrants } from './mediaPreviewGrants';
import { MediaResourceGate } from './mediaResourceGate';
import { publishMediaCopy, resumeMediaPublication } from './mediaPublicCopy';
import { applyMediaDimensionHeaders, buildThumbResponse } from './mediaThumbStore';
import type { IMediaThumbStore } from './mediaThumbStore';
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
  readonly variant?: 'thumb';
}

export interface IMediaAccessWorkflowConfig {
  readonly gate: MediaResourceGate;
  readonly reads?: () => Promise<FixedCredentialStoreReadAuthority>;
  readonly preview?: IMediaPreviewAccess;
  readonly thumbs?: IMediaThumbStore | null;
}

/** Handles saved-media publication, leased private/public reads, and preview-grant sharing. */
export class MediaAccessWorkflow {
  readonly #gate: MediaResourceGate;

  readonly #reads?: () => Promise<FixedCredentialStoreReadAuthority>;

  readonly #preview?: IMediaPreviewAccess;

  readonly #thumbs?: IMediaThumbStore | null;

  constructor(config: IMediaAccessWorkflowConfig) {
    this.#gate = config.gate;
    this.#reads = config.reads;
    this.#preview = config.preview;
    this.#thumbs = config.thumbs;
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
      const url = await publishMediaCopy(this.#gate.storage, this.#gate.assets, {
        asset, source: object, copyDigest, checkpoint: recheck, authorize: () => this.#gate.assets.sealPublication(latestCheck, {
          projectId: asset.projectId,
          resourceId: asset.resourceId,
          incarnation: asset.incarnation,
          accessVersion: ownership.accessVersion,
          savedVersion: asset.savedVersion,
          sha256: asset.sha256,
          operationId,
          copyDigest,
          publicUrl,
        }),
      });
      return { url };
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
    const meta = await new SqlMediaLibrary(this.#gate.database).readThumbKey(asset.projectId, asset.resourceId);
    if (input.variant === 'thumb' && meta?.thumbKey && this.#thumbs) {
      if (!publication) {
        const lease = await this.#acquireReadLease(asset, ownership, input.grant);
        await lease.confirm();
        lease.checkpoint();
      }
      const res = await this.#thumbs.get(meta.thumbKey);
      if (res) return buildThumbResponse(res, { published: Boolean(publication), head: input.head, meta });
    }
    if (publication) {
      const location = publication.state === 'sealed'
        ? await resumeMediaPublication(this.#gate.storage, this.#gate.assets, publication) : publication.publicUrl;
      const headers = new Headers({ location, 'cache-control': 'public, max-age=60' });
      applyMediaDimensionHeaders(headers, meta);
      return new Response(null, { status: 302, headers });
    }
    // Physical storage is an immutable lifetime project fact. Saved epochs are audit, not an ACL.
    if (asset.projectId !== this.#gate.storage.projectId) {
      throw new MediaUnavailableError('Media storage binding does not match asset project');
    }
    const lease = await this.#acquireReadLease(asset, ownership, input.grant);
    const response = await this.#gate.storage.read(asset, { range: input.range, head: input.head }, lease);
    if (!meta?.width || !meta?.height) return response;
    const headers = new Headers(response.headers);
    applyMediaDimensionHeaders(headers, meta);
    return new Response(response.body, { status: response.status, headers });
  }

  async #acquireReadLease(
    asset: Awaited<ReturnType<MediaResourceGate['loadLiveTarget']>>['asset'],
    ownership: IResourceOwnership,
    grant?: string,
  ): Promise<IResourceReadLease> {
    let lease: IResourceReadLease | null = null;
    if (grant && this.#preview) lease = await this.#preview.grants.read(grant, asset, ownership);
    if (!lease) {
      if (!this.#reads) throw MediaAuthError.invalidPass('Private media read requires authentication or a preview grant');
      lease = await (await this.#reads()).read(ownership);
    }
    return lease;
  }

  async share(input: IMediaShareInput): Promise<{ readonly grant: string | null }> {
    MediaValidator.assertShareInput(input, this.#gate.nowMs());
    const target = parsePreviewToken(input.previewToken);
    if (!target || !this.#preview) {
      throw new MediaRequestError('Preview token or preview reader is unavailable');
    }
    const authority = this.#gate.requireAuthority();
    if (this.#reads) await this.#reads();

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
    const savedMedia = await this.#gate.database.prepare(
      'SELECT EXISTS(SELECT 1 FROM media_saved_resources WHERE project_id = ?) AS has_media',
    ).bind(this.#gate.projectId).first<{ readonly has_media: number }>();
    if (!savedMedia?.has_media) return { grant: null };

    const document = await this.#preview.read(target, ownership);
    const { assets, check } = await this.#collectSharedAssets(document, authority, { intent, pageCheck });
    if (assets.length === 0) return { grant: null };

    this.#gate.assertBinding(check);
    const grant = await this.#preview.grants.issueDirect(
      check,
      {
        pageOwnership: ownership,
        previewToken: input.previewToken,
        expiresAtMs: input.expiresAtMs,
        assets,
      },
      () => this.#gate.assertBinding(check),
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
    context: { intent: IResourceMutationIntent; pageCheck: IResourceAuthorityCheck },
  ): Promise<{ assets: IMediaSharedAsset[]; check: IResourceAuthorityCheck }> {
    const { intent, pageCheck } = context;
    let referenced: ReturnType<typeof mediaReferences>;
    try {
      referenced = mediaReferences(document);
    } catch (error) {
      throw new MediaRequestError('Preview document contains malformed media references', {
        parentError: Errors.toError(error),
      });
    }
    const rows = await this.#gate.assets.previewTargets(this.#gate.projectId, referenced);
    const challenges = rows.map(({ ownership }) => ({
      ownership, intent: { ...intent, resourceId: ownership.resourceId, incarnation: ownership.incarnation, accessVersion: ownership.accessVersion },
    }));
    const handles = await authority.prepareMany(challenges);
    let decisionDeadlineMs = pageCheck.decisionDeadlineMs;
    let sourceDeadlineMs = pageCheck.sourceDeadlineMs;
    const assets = rows.map(({ ownership, version, sha256 }, i) => {
      const check = authority.consume(handles[i], challenges[i]);
      this.#gate.assertBinding(check);
      if (check.accessRevision !== pageCheck.accessRevision || check.proof.sessionId !== pageCheck.proof.sessionId
        || check.ceilingDigest !== pageCheck.ceilingDigest) throw MediaAuthError.forbidden('Preview permissions changed');
      decisionDeadlineMs = Math.min(decisionDeadlineMs, check.decisionDeadlineMs);
      sourceDeadlineMs = Math.min(sourceDeadlineMs, check.sourceDeadlineMs);
      return { resourceId: ownership.resourceId, incarnation: ownership.incarnation, accessVersion: ownership.accessVersion, version, sha256 };
    });
    return { assets, check: { ...pageCheck, decisionDeadlineMs, sourceDeadlineMs } };
  }
}
