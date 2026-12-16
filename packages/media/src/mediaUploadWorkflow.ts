import { MEDIA_TICKET_LIFETIME_MS, mediaObjectKey, mediaReference } from '@mosetta/content/media';
import type { IMediaSaved, IMediaUploadInput, IMediaUploadTicket } from '@mosetta/content/media';
import { logTelemetry, safeErrorOf } from '@mosetta/host-platform/platform';
import { ProjectCataloguePolicy } from '@mosetta/identity';
import type {
  IMediaSavedRecord,
  IMediaTicketRecord,
  IResourceAuthorityCheck,
  IResourceMutationIntent,
  IResourceOwnership,
} from '@mosetta/tenancy';
import { MediaAuthError, MediaRequestError } from './errors';
import { MediaResourceGate } from './mediaResourceGate';
import { MediaValidator } from './mediaValidation';
import type { IMediaCompleteInput } from './mediaValidation';
import { MediaDigestCalculator } from './streamDigests';

function formatSavedMedia(asset: IMediaSavedRecord): IMediaSaved {
  return {
    resourceId: asset.resourceId,
    incarnation: asset.incarnation,
    reference: mediaReference(asset),
    type: asset.type,
    size: asset.size,
  };
}

/** Handles authenticated upload ticket issuance and personal staging-to-saved completion. */
export class MediaUploadWorkflow {
  readonly #gate: MediaResourceGate;

  constructor(gate: MediaResourceGate) {
    this.#gate = gate;
  }

  async issue(input: IMediaUploadInput): Promise<IMediaUploadTicket> {
    MediaValidator.assertUploadInput(input);
    const authority = this.#gate.requireAuthority();
    const ticket = MediaDigestCalculator.randomHex(32);
    const ticketDigest = await ProjectCataloguePolicy.hash(ticket);
    const id = crypto.randomUUID();
    const incarnation = crypto.randomUUID();
    const at = this.#gate.nowMs();
    const operationId = crypto.randomUUID();
    const publishOperationId = crypto.randomUUID();
    const finalKey = mediaObjectKey(input.name, input.type, new Date(at)).replace('media/', `media/${id}/`);
    const stagingKey = `staging/${encodeURIComponent(this.#gate.projectId)}/${id}/${incarnation}`;
    const commandDigest = await MediaResourceGate.digest({
      ticketDigest,
      ...input,
      stagingKey,
      finalKey,
      publishOperationId,
    });
    const intent: IResourceMutationIntent = {
      operationId,
      projectId: this.#gate.projectId,
      resourceId: id,
      incarnation,
      accessVersion: 1,
      operation: 'save',
      payloadDigest: commandDigest,
      recovery: { stagingRef: stagingKey },
    };
    const candidateOwnership: IResourceOwnership = {
      projectId: this.#gate.projectId,
      resourceId: id,
      kind: 'media',
      lookupKey: finalKey,
      incarnation,
      scopeId: input.scopeId,
      accessVersion: 1,
      state: 'live',
    };
    const check = await this.#gate.authorize(authority, intent, candidateOwnership);
    try {
      const record = await this.#buildTicketRecord({
        check,
        input,
        ticketDigest,
        id,
        incarnation,
        at,
        operationId,
        publishOperationId,
        stagingKey,
        finalKey,
        commandDigest,
      });
      this.#gate.assertTicketUnexpired(record);
      this.#gate.assertBinding(check);
      const issued = await this.#gate.tickets.issueDirect(check, record, { originalName: input.name, createdAt: at });
      if (!issued.ok) {
        if (issued.code === 'QUOTA') throw new MediaRequestError('Project media quota exceeded', { status: 429, publicMessage: 'Project media quota exceeded' });
        throw MediaAuthError.forbidden('Media upload ticket issuance was rejected');
      }
      const checkpoint = (): void => {
        this.#gate.assertBinding(check);
        this.#gate.assertTicketUnexpired(record);
      };
      checkpoint();
      const upload = await this.#gate.storage.issue(record, checkpoint);
      checkpoint();
      return { ticket, expiresAtMs: record.expiresAtMs, upload };
    } catch (error) {
      logTelemetry('error', 'media.issue.error', {
        projectId: this.#gate.projectId,
        operationId,
        error: safeErrorOf(error),
      });
      throw error;
    }
  }

  async complete(input: IMediaCompleteInput): Promise<IMediaSaved> {
    MediaValidator.assertTicketInput(input);
    const { ticket, ownership } = await this.#loadValidTicketAndOwnership(input.ticket);
    const commandDigest = await MediaResourceGate.digest({
      action: 'complete',
      ticket: ticket.ticketDigest,
      sha256: ticket.sha256,
      size: ticket.size,
      type: ticket.type,
    });
    const intent: IResourceMutationIntent = {
      operationId: ticket.publishOperationId,
      projectId: this.#gate.projectId,
      resourceId: ticket.resourceId,
      incarnation: ticket.incarnation,
      accessVersion: ticket.accessVersion,
      operation: 'save',
      payloadDigest: commandDigest,
      recovery: { stagingRef: ticket.stagingKey },
    };
    const authority = await this.#gate.continuationAuthority(ticket);
    let latestCheck = await this.#gate.authorize(authority, intent, ownership);
    this.#gate.assertBinding(latestCheck, ticket);
    const existing = await this.#gate.assets.saved(this.#gate.projectId, ticket.resourceId);
    if (existing && existing.incarnation === ticket.incarnation && existing.completionOperationId === ticket.publishOperationId) {
      return formatSavedMedia(existing);
    }
    const deadlineCheckpoint = (): void => {
      this.#gate.assertTicketUnexpired(ticket);
      this.#gate.assertBinding(latestCheck, ticket);
    };
    const recheck = async (): Promise<void> => {
      this.#gate.assertTicketUnexpired(ticket);
      latestCheck = await this.#gate.authorize(authority, intent, ownership);
      this.#gate.assertBinding(latestCheck, ticket);
    };
    try {
      const object = await this.#gate.storage.inspectStage(ticket, deadlineCheckpoint);
      MediaValidator.assertStoredBytesMatch(object, ticket);
      this.#gate.assertTicketUnexpired(ticket);
      const savedKey = `saved/${encodeURIComponent(this.#gate.projectId)}/${ticket.resourceId}/${ticket.incarnation}/${ticket.sha256}`;
      const copyDigest = await MediaResourceGate.digest({
        action: 'save-copy',
        ticket: ticket.ticketDigest,
        source: object.version,
        savedKey,
        sha256: ticket.sha256,
        size: ticket.size,
        type: ticket.type,
      });
      const copied = await this.#gate.storage.save({ ticket, source: object, savedKey, copyDigest }, recheck);
      MediaValidator.assertStoredBytesMatch(copied, ticket);
      this.#gate.assertTicketUnexpired(ticket);
      this.#gate.assertBinding(latestCheck, ticket);
      const committed = await this.#gate.assets.completeDirect(latestCheck, {
        ticket,
        savedKey,
        savedVersion: copied.version,
        md5: object.md5 ?? null,
      });
      if (!committed.ok) {
        throw MediaAuthError.forbidden('Media completion commit was rejected');
      }
      return formatSavedMedia(committed.asset);
    } catch (error) {
      logTelemetry('error', 'media.complete.error', {
        projectId: this.#gate.projectId,
        operationId: ticket.publishOperationId,
        error: safeErrorOf(error),
      });
      throw error;
    }
  }

  async #buildTicketRecord(params: {
    readonly check: IResourceAuthorityCheck;
    readonly input: IMediaUploadInput;
    readonly ticketDigest: string;
    readonly id: string;
    readonly incarnation: string;
    readonly at: number;
    readonly operationId: string;
    readonly publishOperationId: string;
    readonly stagingKey: string;
    readonly finalKey: string;
    readonly commandDigest: string;
  }): Promise<IMediaTicketRecord> {
    const continuation = await this.#gate.sealContinuation(params.check.proof);
    return {
      ticketDigest: params.ticketDigest,
      projectId: this.#gate.projectId,
      resourceId: params.id,
      incarnation: params.incarnation,
      accessVersion: 1,
      scopeId: params.input.scopeId,
      ownerPersonId: params.check.proof.personId,
      ownerProofDigest: await MediaResourceGate.digest(params.check.proof),
      continuation,
      sourceKey: this.#gate.storage.sourceKey,
      sourceGeneration: this.#gate.storage.sourceGeneration,
      commandDigest: params.commandDigest,
      sha256: params.input.sha256,
      size: params.input.size,
      type: params.input.type,
      stagingKey: params.stagingKey,
      finalKey: params.finalKey,
      issueOperationId: params.operationId,
      publishOperationId: params.publishOperationId,
      expiresAtMs: Math.min(params.at + MEDIA_TICKET_LIFETIME_MS, continuation.expiresAtMs),
    };
  }

  async #loadValidTicketAndOwnership(rawTicket: string): Promise<{
    readonly ticket: IMediaTicketRecord;
    readonly ownership: IResourceOwnership;
  }> {
    const ticket = await this.#gate.tickets.read(await ProjectCataloguePolicy.hash(rawTicket));
    if (!ticket || ticket.projectId !== this.#gate.projectId) {
      throw MediaAuthError.forbidden('Media upload ticket was not found for this project');
    }
    this.#gate.assertTicketUnexpired(ticket);
    const ownership = await this.#gate.ownership.read(this.#gate.projectId, ticket.resourceId);
    if (
      !ownership
      || ownership.kind !== 'media'
      || ownership.state !== 'live'
      || ownership.incarnation !== ticket.incarnation
      || ownership.scopeId !== ticket.scopeId
      || ownership.accessVersion !== ticket.accessVersion
    ) {
      throw MediaAuthError.forbidden('Media upload ticket ownership is no longer live');
    }
    return { ticket, ownership };
  }
}
