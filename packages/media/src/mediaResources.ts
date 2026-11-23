import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IdentityContinuations } from '@mosetta/identity';
import {
  ResourceReservationAuthority,
  SqlMediaResources,
  SqlMediaUploads,
  SqlResourceOwnership,
} from '@mosetta/tenancy';
import type {
  IMediaSavedRecord,
  IMediaTicketRecord,
  IResourceAuthorityCheck,
  IResourceMutationIntent,
  IResourceOwnership,
  ISqlDatabase,
} from '@mosetta/tenancy';
import { MEDIA_TICKET_LIFETIME_MS, isMediaTarget, mediaIssue, mediaObjectKey, mediaReference, mediaReferences } from '@mosetta/content/media';
import type { IMediaPublished, IMediaResourcePort, IMediaResourceTarget, IMediaSaved, IMediaUploadInput, IMediaUploadTicket } from '@mosetta/content/media';
import { parsePreviewToken } from '@mosetta/server/previewToken';
import type { IPreviewTarget } from '@mosetta/server/previewToken';
import type { FixedCredentialStoreReadAuthority, IResourceReadLease } from '@mosetta/host-platform/authorities';
import { logTelemetry, safeErrorOf } from '@mosetta/host-platform/platform';
import type { IMediaSharedAsset, MediaPreviewGrants } from './mediaPreviewGrants';
import type { IMediaStorageBinding, IMediaStoredBytes } from './storageModel';

const digest = (value: unknown) => ProjectCataloguePolicy.hash(JSON.stringify(value));
const opaque = () => [...crypto.getRandomValues(new Uint8Array(32))].map((one) => one.toString(16).padStart(2, '0')).join('');

export interface IRootMediaInput {
  readonly database: ISqlDatabase;
  readonly projectId: string;
  readonly authority: ResourceReservationAuthority | null;
  readonly continuations: IdentityContinuations;
  readonly storage: IMediaStorageBinding;
  readonly reads?: () => Promise<FixedCredentialStoreReadAuthority>;
  readonly preview?: {
    readonly grants: MediaPreviewGrants;
    read(target: IPreviewTarget, ownership: IResourceOwnership): Promise<unknown>;
  };
  readonly now?: () => number;
}

/** Per-event Root only. Completion is personal; saved bytes and publication are project resources. */
export class RootMediaResources implements IMediaResourcePort {
  readonly #input: IRootMediaInput;

  readonly #tickets: SqlMediaUploads;

  readonly #assets: SqlMediaResources;

  readonly #ownership: SqlResourceOwnership;

  constructor(input: IRootMediaInput) {
    this.#input = input;
    this.#tickets = new SqlMediaUploads(input.database);
    this.#assets = new SqlMediaResources(input.database);
    this.#ownership = new SqlResourceOwnership(input.database);
  }

  #time() {
    const at = (this.#input.now ?? Date.now)();
    if (!Number.isSafeInteger(at) || at < 0)
      throw new IdentityError('INVALID_CONFIG');
    return at;
  }

  #authority() {
    if (!this.#input.authority)
      throw new IdentityError('INVALID_PASS');
    return this.#input.authority;
  }

  #binding(check: IResourceAuthorityCheck, source?: Pick<IMediaSavedRecord, 'sourceKey' | 'sourceGeneration'>) {
    const at = this.#time();
    if (check.proof.expiresAt * 1000 <= at)
      throw new IdentityError('INVALID_PASS');
    if (check.sourceDeadlineMs <= at || check.cacheable && check.decisionDeadlineMs <= at || this.#input.storage.projectId !== this.#input.projectId
            || check.catalogue.sourceKey !== this.#input.storage.sourceKey || check.catalogue.sourceGeneration !== this.#input.storage.sourceGeneration
            || source && (source.sourceKey !== this.#input.storage.sourceKey || source.sourceGeneration !== this.#input.storage.sourceGeneration))
      throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  #unexpired(ticket: IMediaTicketRecord) {
    if (ticket.expiresAtMs <= this.#time())
      throw new IdentityError('INVALID_PASS');
  }

  async #target(input: IMediaResourceTarget): Promise<{
    asset: IMediaSavedRecord;
    ownership: IResourceOwnership;
  }> {
    if (!input || Object.keys(input).some((key) => !['resourceId', 'incarnation'].includes(key)) || !isMediaTarget(input))
      throw new IdentityError('INVALID_REQUEST');
    const [asset, ownership] = await Promise.all([this.#assets.saved(this.#input.projectId, input.resourceId), this.#ownership.read(this.#input.projectId, input.resourceId)]);
    if (!asset || !ownership || ownership.kind !== 'media' || ownership.state !== 'live' || asset.incarnation !== input.incarnation || ownership.incarnation !== input.incarnation || ownership.scopeId === null)
      throw new IdentityError('FORBIDDEN');
    return { asset, ownership };
  }

  async #check(authority: ResourceReservationAuthority, intent: IResourceMutationIntent, ownership: IResourceOwnership) {
    const challenge = { intent, ownership };
    const check = authority.consume(await authority.prepare(challenge), challenge);
    this.#binding(check);
    return check;
  }

  async issue(input: IMediaUploadInput): Promise<IMediaUploadTicket> {
    if (!input || Object.keys(input).some((key) => !['scopeId', 'name', 'type', 'size', 'sha256'].includes(key)) || typeof input.scopeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(input.scopeId)
            || typeof input.name !== 'string' || !input.name || input.name.length > 200 || typeof input.type !== 'string' || typeof input.size !== 'number' || mediaIssue(input.type, input.size) || typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256))
      throw new IdentityError('INVALID_REQUEST');
    const authority = this.#authority();
    const ticket = opaque();
    const ticketDigest = await ProjectCataloguePolicy.hash(ticket);
    const id = crypto.randomUUID();
    const incarnation = crypto.randomUUID();
    const at = this.#time();
    const operationId = crypto.randomUUID();
    const publishOperationId = crypto.randomUUID();
    const finalKey = mediaObjectKey(input.name, input.type, new Date(at)).replace('media/', `media/${id}/`);
    const stagingKey = `staging/${encodeURIComponent(this.#input.projectId)}/${id}/${incarnation}`;
    const commandDigest = await digest({ ticketDigest, ...input, stagingKey, finalKey, publishOperationId });
    const intent: IResourceMutationIntent = { operationId, projectId: this.#input.projectId, resourceId: id, incarnation, accessVersion: 1, operation: 'save', payloadDigest: commandDigest, recovery: { stagingRef: stagingKey } };
    const candidateOwnership: IResourceOwnership = {
      projectId: this.#input.projectId,
      resourceId: id,
      kind: 'media',
      lookupKey: finalKey,
      incarnation,
      scopeId: input.scopeId,
      accessVersion: 1,
      state: 'live',
    };
    const check = await this.#check(authority, intent, candidateOwnership);
    try {
      const continuation = await this.#input.continuations.seal(check.proof, this.#input.projectId);
      const record: IMediaTicketRecord = {
        ticketDigest,
        projectId: this.#input.projectId,
        resourceId: id,
        incarnation,
        accessVersion: 1,
        scopeId: input.scopeId,
        ownerPersonId: check.proof.personId,
        ownerProofDigest: await digest(check.proof),
        continuation,
        sourceKey: this.#input.storage.sourceKey,
        sourceGeneration: this.#input.storage.sourceGeneration,
        commandDigest,
        sha256: input.sha256,
        size: input.size,
        type: input.type,
        stagingKey,
        finalKey,
        issueOperationId: operationId,
        publishOperationId,
        expiresAtMs: Math.min(at + MEDIA_TICKET_LIFETIME_MS, continuation.expiresAtMs),
      };
      this.#unexpired(record);
      this.#binding(check);
      const issued = await this.#tickets.issueDirect(check, record);
      if (!issued.ok)
        throw new IdentityError('FORBIDDEN');
      const checkpoint = () => {
        this.#binding(check);
        this.#unexpired(record);
      };
      checkpoint();
      const upload = await this.#input.storage.issue(record, checkpoint);
      checkpoint();
      return { ticket, expiresAtMs: record.expiresAtMs, upload };
    } catch (error) {
      logTelemetry('error', 'media.issue.error', {
        projectId: this.#input.projectId, operationId, error: safeErrorOf(error),
      });
      throw error;
    }
  }

  async #continued(ticket: IMediaTicketRecord) {
    if (await digest(ticket.continuation.proof) !== ticket.ownerProofDigest || ticket.ownerPersonId !== ticket.continuation.proof.personId || ticket.expiresAtMs > ticket.continuation.expiresAtMs)
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    const base = this.#authority();
    return new ResourceReservationAuthority(async (challenge) => {
      const check = base.consume(await base.prepare(challenge), challenge);
      await this.#input.continuations.allow(ticket.continuation, check.proof, { projectId: this.#input.projectId, permission: 'content.edit', scopeId: ticket.scopeId });
      return check;
    });
  }

  #same(object: IMediaStoredBytes | null, expected: {
    sha256: string;
    size: number;
    type: string;
  }) {
    if (!object || !object.version || object.sha256 !== expected.sha256 || object.size !== expected.size || object.type !== expected.type)
      throw new IdentityError('FORBIDDEN');
  }

  #saved(asset: IMediaSavedRecord): IMediaSaved {
    return { resourceId: asset.resourceId, incarnation: asset.incarnation, reference: mediaReference(asset), type: asset.type, size: asset.size };
  }

  async complete(input: {
    readonly ticket: string;
  }): Promise<IMediaSaved> {
    if (!input || Object.keys(input).length !== 1 || typeof input.ticket !== 'string' || !/^[a-f0-9]{64}$/.test(input.ticket))
      throw new IdentityError('INVALID_REQUEST');
    const ticket = await this.#tickets.read(await ProjectCataloguePolicy.hash(input.ticket));
    if (!ticket || ticket.projectId !== this.#input.projectId)
      throw new IdentityError('FORBIDDEN');
    this.#unexpired(ticket);
    const ownership = await this.#ownership.read(this.#input.projectId, ticket.resourceId);
    if (!ownership || ownership.kind !== 'media' || ownership.state !== 'live' || ownership.incarnation !== ticket.incarnation || ownership.scopeId !== ticket.scopeId || ownership.accessVersion !== ticket.accessVersion)
      throw new IdentityError('FORBIDDEN');
    const commandDigest = await digest({ action: 'complete', ticket: ticket.ticketDigest, sha256: ticket.sha256, size: ticket.size, type: ticket.type });
    const intent: IResourceMutationIntent = { operationId: ticket.publishOperationId, projectId: this.#input.projectId, resourceId: ticket.resourceId, incarnation: ticket.incarnation, accessVersion: ticket.accessVersion, operation: 'save', payloadDigest: commandDigest, recovery: { stagingRef: ticket.stagingKey } };
    const authority = await this.#continued(ticket);
    let latestCheck = await this.#check(authority, intent, ownership);
    this.#binding(latestCheck, ticket);
    const existing = await this.#assets.saved(this.#input.projectId, ticket.resourceId);
    if (existing && existing.incarnation === ticket.incarnation && existing.completionOperationId === ticket.publishOperationId)
      return this.#saved(existing);
    const deadlineCheckpoint = () => {
      this.#unexpired(ticket);
      this.#binding(latestCheck, ticket);
    };
    const recheck = async () => {
      this.#unexpired(ticket);
      latestCheck = await this.#check(authority, intent, ownership);
      this.#binding(latestCheck, ticket);
    };
    try {
      const object = await this.#input.storage.inspectStage(ticket, deadlineCheckpoint);
      this.#same(object, ticket);
      this.#unexpired(ticket);
      const savedKey = `saved/${encodeURIComponent(this.#input.projectId)}/${ticket.resourceId}/${ticket.incarnation}/${ticket.sha256}`;
      const copyDigest = await digest({ action: 'save-copy', ticket: ticket.ticketDigest, source: object.version, savedKey, sha256: ticket.sha256, size: ticket.size, type: ticket.type });
      const copied = await this.#input.storage.save({ ticket, source: object, savedKey, copyDigest }, recheck);
      this.#same(copied, ticket);
      this.#unexpired(ticket);
      this.#binding(latestCheck, ticket);
      const committed = await this.#assets.completeDirect(latestCheck, {
        ticket,
        savedKey,
        savedVersion: copied.version,
        md5: object.md5 ?? null,
      });
      if (!committed.ok)
        throw new IdentityError('FORBIDDEN');
      return this.#saved(committed.asset);
    } catch (error) {
      logTelemetry('error', 'media.complete.error', {
        projectId: this.#input.projectId, operationId: ticket.publishOperationId, error: safeErrorOf(error),
      });
      throw error;
    }
  }

  async publish(input: IMediaResourceTarget): Promise<IMediaPublished> {
    const { asset, ownership } = await this.#target(input);
    const authority = this.#authority();
    const operationId = crypto.randomUUID();
    const payloadDigest = await digest({ action: 'publish-media', projectId: asset.projectId, resourceId: asset.resourceId, incarnation: asset.incarnation, version: asset.savedVersion, sha256: asset.sha256, finalKey: asset.finalKey });
    const intent: IResourceMutationIntent = { operationId, projectId: this.#input.projectId, resourceId: asset.resourceId, incarnation: asset.incarnation, accessVersion: ownership.accessVersion, operation: 'publish', payloadDigest, recovery: { stagingRef: asset.savedKey } };
    // Fresh current publisher only: no original uploader, old grant or ticket deadline is consulted.
    let latestCheck = await this.#check(authority, intent, ownership);
    const prior = await this.#assets.publication(asset.projectId, asset.resourceId);
    if (prior?.state === 'published' && prior.incarnation === asset.incarnation)
      return { url: prior.publicUrl };
    const deadlineCheckpoint = () => {
      this.#binding(latestCheck);
    };
    const recheck = async () => {
      latestCheck = await this.#check(authority, intent, ownership);
    };
    try {
      const object = await this.#input.storage.inspectSaved(asset, deadlineCheckpoint);
      this.#same(object, asset);
      if (object.version !== asset.savedVersion)
        throw new IdentityError('FORBIDDEN');
      const copyDigest = await digest({ payloadDigest, sourceVersion: object.version, sha256: asset.sha256 });
      const publicUrl = this.#input.storage.publicUrl(asset.finalKey);
      const copied = await this.#input.storage.publish({ asset, source: object, copyDigest }, recheck);
      this.#same(copied, asset);
      const requestDigest = await digest({ action: 'publish-media-copy', copyDigest, finalKey: asset.finalKey, publicVersion: copied.version, sha256: asset.sha256 });
      this.#binding(latestCheck);
      const committed = await this.#assets.publishDirect(latestCheck, {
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
      if (!committed.ok)
        throw new IdentityError('FORBIDDEN');
      return { url: committed.publication.publicUrl };
    } catch (error) {
      logTelemetry('error', 'media.publish.error', {
        projectId: this.#input.projectId, resourceId: asset.resourceId, operationId, error: safeErrorOf(error),
      });
      throw error;
    }
  }

  async read(input: IMediaResourceTarget & {
    readonly range?: string;
    readonly head?: boolean;
    readonly grant?: string;
  }): Promise<Response> {
    const { asset, ownership } = await this.#target({ resourceId: input.resourceId, incarnation: input.incarnation });
    const publication = await this.#assets.publication(asset.projectId, asset.resourceId);
    if (publication?.state === 'published')
      return new Response(null, { status: 302, headers: { location: publication.publicUrl, 'cache-control': 'public, max-age=60' } });
    // Physical storage is an immutable lifetime project fact. Saved epochs are audit, not an ACL.
    if (asset.projectId !== this.#input.storage.projectId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    let lease: IResourceReadLease | null = null;
    if (input.grant && this.#input.preview)
      lease = await this.#input.preview.grants.read(input.grant, asset, ownership);
    if (!lease) {
      if (!this.#input.reads)
        throw new IdentityError('INVALID_PASS');
      lease = await (await this.#input.reads()).read(ownership);
    }
    return this.#input.storage.read(asset, { range: input.range, head: input.head }, lease);
  }

  async share(input: {
    readonly previewToken: string;
    readonly expiresAtMs: number;
  }): Promise<{
    readonly grant: string | null;
  }> {
    if (!input || Object.keys(input).some((key) => !['previewToken', 'expiresAtMs'].includes(key))
      || typeof input.previewToken !== 'string' || !Number.isSafeInteger(input.expiresAtMs)
      || input.expiresAtMs <= this.#time() || input.expiresAtMs > this.#time() + 7 * 86400000) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const target = parsePreviewToken(input.previewToken);
    if (!target || !this.#input.preview) throw new IdentityError('INVALID_REQUEST');
    const authority = this.#authority();
    const savedMedia = await this.#input.database.prepare(
      'SELECT EXISTS(SELECT 1 FROM media_saved_resources WHERE project_id = ?) AS has_media',
    ).bind(this.#input.projectId).first<{ has_media: number }>();
    if (!savedMedia?.has_media) return { grant: null };

    const ownership = await this.#ownership.lookup(this.#input.projectId, target.kind, `${target.kind}/${target.page}`);
    if (!ownership || ownership.scopeId === null || ownership.state !== 'live') {
      throw new IdentityError('FORBIDDEN');
    }

    const operationId = crypto.randomUUID();
    const commandDigest = await digest({ action: 'share-media', target: input.previewToken, expiresAtMs: input.expiresAtMs });
    const intent: IResourceMutationIntent = {
      operationId,
      projectId: this.#input.projectId,
      resourceId: ownership.resourceId,
      incarnation: ownership.incarnation,
      accessVersion: ownership.accessVersion,
      operation: 'metadata',
      payloadDigest: commandDigest,
      recovery: { payload: JSON.stringify({ previewToken: input.previewToken }) },
    };
    const pageCheck = await this.#check(authority, intent, ownership);

    const document = await this.#input.preview.read(target, ownership);
    let referenced: ReturnType<typeof mediaReferences>;
    try {
      referenced = mediaReferences(document);
    } catch {
      throw new IdentityError('INVALID_REQUEST');
    }

    const assets: IMediaSharedAsset[] = [];
    for (const reference of referenced) {
      const saved = await this.#target(reference);
      if ((await this.#assets.publication(saved.asset.projectId, saved.asset.resourceId))?.state === 'published') {
        continue;
      }
      await this.#check(authority, {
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

    if (assets.length === 0) return { grant: null };

    this.#binding(pageCheck);
    const grant = await this.#input.preview.grants.issueDirect(
      pageCheck,
      {
        pageOwnership: ownership,
        previewToken: input.previewToken,
        expiresAtMs: input.expiresAtMs,
        assets,
      },
      () => this.#binding(pageCheck),
    );
    return { grant };
  }
}
