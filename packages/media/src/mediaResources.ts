import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IdentityContinuations } from '@mosetta/identity';
import { ResourceReservationAuthority } from '@mosetta/tenancy';
import type { ISqlDatabase, IResourceOwnership, IResourceMutationIntent, IResourceAuthorityCheck } from '@mosetta/tenancy';
import { SqlResourceOwnership } from '@mosetta/tenancy';
import { SqlResourceInitializations } from '@mosetta/tenancy';
import { SqlResourceReservations } from '@mosetta/tenancy';
import { SqlResourceExecution } from '@mosetta/tenancy';
import { SqlMediaUploads } from '@mosetta/tenancy';
import type { IMediaTicketRecord } from '@mosetta/tenancy';
import { SqlMediaResources } from '@mosetta/tenancy';
import type { IMediaSavedRecord } from '@mosetta/tenancy';
import { MEDIA_TICKET_LIFETIME_MS, isMediaTarget, mediaIssue, mediaObjectKey, mediaReference, mediaReferences } from '@mosetta/content/media';
import type { IMediaResourcePort, IMediaResourceTarget, IMediaSaved, IMediaUploadInput, IMediaUploadTicket, IMediaPublished } from '@mosetta/content/media';
import { parsePreviewToken } from '@mosetta/server/previewToken';
import type { IPreviewTarget } from '@mosetta/server/previewToken';
import type { FixedCredentialStoreReadAuthority, IResourceReadLease } from '@mosetta/host-platform/authorities';
import { logTelemetry, safeErrorOf } from '@mosetta/host-platform/platform';
import type { MediaPreviewGrants, IMediaSharedAsset } from './mediaPreviewGrants';
import { MediaExecutionIo } from './mediaExecutionIo';
import type { IMediaExecutionIo, IMediaStorageBinding, IMediaStoredBytes } from './storageModel';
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
    read(target: IPreviewTarget, ownership: IResourceOwnership, io: IMediaExecutionIo): Promise<unknown>;
  };
  readonly now?: () => number;
  readonly reconcileStale?: () => Promise<number>;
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

  #execution(authority: ResourceReservationAuthority) {
    return { reservations: new SqlResourceReservations(this.#input.database, authority), execution: new SqlResourceExecution(this.#input.database, authority, () => this.#time()) };
  }

  async #releaseOrFence(
    execution: SqlResourceExecution,
    reservations: SqlResourceReservations,
    operationId: string,
    nonce: string,
    handle: object | null,
    steps: number,
    canCancel: boolean,
    evidence: string,
  ): Promise<void> {
    try {
      if (canCancel && handle) {
        await (steps === 0 ? execution.abortBeforeSteps(handle) : execution.finish(handle)).catch(() => undefined);
      }
      await reservations.markUncertain(operationId, nonce);
      if (canCancel) await reservations.recover(operationId, nonce, false, evidence);
    } catch { /* Fail closed if cleanup cannot confirm. */ }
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
    const initializations = new SqlResourceInitializations(this.#input.database, authority);
    const reserved = await initializations.reserveNew({ projectId: this.#input.projectId, resourceId: id, incarnation, accessVersion: 1, scopeId: input.scopeId, kind: 'media', lookupKey: finalKey }, intent);
    if (!reserved.ok)
      throw new IdentityError('FORBIDDEN');
    const mutation = reserved.mutation;
    const { execution, reservations } = this.#execution(authority);
    let handle: object | null = null;
    let ticketStepStarted = false;
    try {
      this.#binding(mutation.authority);
      const continuation = await this.#input.continuations.seal(mutation.authority.proof, this.#input.projectId);
      const record: IMediaTicketRecord = { ticketDigest, projectId: this.#input.projectId, resourceId: id, incarnation, accessVersion: 1, scopeId: input.scopeId, ownerPersonId: mutation.authority.proof.personId, ownerProofDigest: await digest(mutation.authority.proof), continuation,
        sourceKey: this.#input.storage.sourceKey, sourceGeneration: this.#input.storage.sourceGeneration, commandDigest, sha256: input.sha256, size: input.size, type: input.type, stagingKey, finalKey, issueOperationId: operationId, publishOperationId, expiresAtMs: Math.min(at + MEDIA_TICKET_LIFETIME_MS, continuation.expiresAtMs) };
      handle = await execution.claim(operationId, mutation.nonce);
      if (!handle)
        throw new IdentityError('FORBIDDEN');
      ticketStepStarted = true;
      const upload = await execution.step(handle, 'media-ticket', commandDigest, async (checkpoint) => {
        this.#unexpired(record);
        await this.#tickets.create(record, mutation);
        checkpoint();
        const value = await this.#input.storage.issue(record, checkpoint);
        this.#unexpired(record);
        return { confirmed: true, value };
      });
      await execution.finish(handle); handle = null;
      if (!await reservations.complete(operationId, mutation.nonce))
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { ticket, expiresAtMs: record.expiresAtMs, upload };
    } catch (error) {
      logTelemetry('error', 'media.issue.error', {
        projectId: this.#input.projectId, operationId, ticketStepStarted, error: safeErrorOf(error),
      });
      try {
        if (!ticketStepStarted) {
          if (handle) await execution.abortBeforeSteps(handle);
          await reservations.markUncertain(operationId, mutation.nonce);
          await initializations.abortBeforeWrites(operationId, mutation.nonce);
        } else {
          await reservations.markUncertain(operationId, mutation.nonce);
        }
      } catch { /* Fail closed if cleanup cannot confirm. */ }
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
    const check = await this.#check(authority, intent, ownership);
    const { execution, reservations } = this.#execution(authority);
    const old = await reservations.inspect(intent.operationId);
    if (old?.state === 'completed')
      return this.#saved(await this.#assets.materializeSave(ticket));
    this.#binding(check, ticket);
    const reserved = await reservations.reserve(intent);
    if (!reserved.ok)
      throw new IdentityError('FORBIDDEN');
    const mutation = reserved.mutation;
    let handle: object | null = null;
    let io: MediaExecutionIo | null = null;
    let sealed = false;
    try {
      this.#binding(mutation.authority, ticket);
      handle = await execution.claim(mutation.operationId, mutation.nonce);
      if (!handle)
        throw new IdentityError('FORBIDDEN');
      io = new MediaExecutionIo(execution, handle);
      const object = await this.#input.storage.inspectStage(ticket, io);
      this.#same(object, ticket);
      this.#unexpired(ticket);
      const savedKey = `saved/${encodeURIComponent(this.#input.projectId)}/${ticket.resourceId}/${ticket.incarnation}/${ticket.sha256}`;
      const copyDigest = await digest({ action: 'save-copy', ticket: ticket.ticketDigest, source: object.version, savedKey, sha256: ticket.sha256, size: ticket.size, type: ticket.type });
      sealed = true;
      await this.#assets.sealCompletion(ticket, mutation, object.version, savedKey, object.md5 ?? null, copyDigest);
      const copied = await this.#input.storage.save({ ticket, source: object, savedKey, copyDigest }, io);
      this.#same(copied.value, ticket);
      await this.#assets.copiedSave(ticket, mutation, copied.value.version, copied.requestDigest);
      await execution.finish(handle); handle = null;
      if (!await reservations.complete(mutation.operationId, mutation.nonce))
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      return this.#saved(await this.#assets.materializeSave(ticket));
    } catch (error) {
      logTelemetry('error', 'media.complete.error', {
        projectId: this.#input.projectId, operationId: mutation.operationId, sealed, steps: io?.steps ?? 0, error: safeErrorOf(error),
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
    const check = await this.#check(authority, intent, ownership);
    const prior = await this.#assets.publication(asset.projectId, asset.resourceId);
    if (prior) {
      const published = prior.state === 'published' ? prior : await this.#assets.materializePublication(asset);
      return { url: published.publicUrl };
    }
    this.#binding(check);
    const { execution, reservations } = this.#execution(authority);
    let reserved = await reservations.reserve(intent);
    if (!reserved.ok && this.#input.reconcileStale) {
      const healed = await this.#input.reconcileStale();
      if (healed > 0) reserved = await reservations.reserve(intent);
    }
    if (!reserved.ok) {
      logTelemetry('warn', 'media.publish.reserve_refused', {
        projectId: this.#input.projectId, resourceId: ownership.resourceId, operationId,
      });
      throw new IdentityError('FORBIDDEN');
    }
    const mutation = reserved.mutation;
    let handle: object | null = null;
    let io: MediaExecutionIo | null = null;
    let sealed = false;
    try {
      this.#binding(mutation.authority);
      handle = await execution.claim(operationId, mutation.nonce);
      if (!handle)
        throw new IdentityError('FORBIDDEN');
      io = new MediaExecutionIo(execution, handle);
      const object = await this.#input.storage.inspectSaved(asset, io);
      this.#same(object, asset);
      if (object.version !== asset.savedVersion)
        throw new IdentityError('FORBIDDEN');
      const copyDigest = await digest({ payloadDigest, sourceVersion: object.version, sha256: asset.sha256 });
      const publicUrl = this.#input.storage.publicUrl(asset.finalKey);
      sealed = true;
      await this.#assets.sealPublication(asset, mutation, copyDigest, publicUrl);
      const copied = await this.#input.storage.publish({ asset, source: object, copyDigest }, io);
      this.#same(copied.value, asset);
      await this.#assets.copiedPublication(asset, mutation, copied.value.version, copied.requestDigest);
      await execution.finish(handle); handle = null;
      if (!await reservations.complete(operationId, mutation.nonce))
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { url: (await this.#assets.materializePublication(asset)).publicUrl };
    } catch (error) {
      logTelemetry('error', 'media.publish.error', {
        projectId: this.#input.projectId, resourceId: asset.resourceId, operationId, sealed, steps: io?.steps ?? 0, error: safeErrorOf(error),
      });
      await this.#releaseOrFence(
        execution, reservations, operationId, mutation.nonce, handle, io?.steps ?? 0, !sealed,
        'Definite media publish failure before sealed public copy',
      );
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
    if (!input || Object.keys(input).some((key) => !['previewToken', 'expiresAtMs'].includes(key)) || typeof input.previewToken !== 'string' || !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= this.#time() || input.expiresAtMs > this.#time() + 7 * 86400000)
      throw new IdentityError('INVALID_REQUEST');
    const target = parsePreviewToken(input.previewToken);
    if (!target || !this.#input.preview)
      throw new IdentityError('INVALID_REQUEST');
    const authority = this.#authority();
    const savedMedia = await this.#input.database.prepare(
      'SELECT EXISTS(SELECT 1 FROM media_saved_resources WHERE project_id = ?) AS has_media',
    ).bind(this.#input.projectId).first<{ has_media: number }>();
    if (!savedMedia?.has_media)
      return { grant: null };
    const ownership = await this.#ownership.lookup(this.#input.projectId, target.kind, `${target.kind}/${target.page}`);
    if (!ownership || ownership.scopeId === null || ownership.state !== 'live')
      throw new IdentityError('FORBIDDEN');
    const operationId = crypto.randomUUID();
    const commandDigest = await digest({ action: 'share-media', target: input.previewToken, expiresAtMs: input.expiresAtMs });
    const intent: IResourceMutationIntent = { operationId, projectId: this.#input.projectId, resourceId: ownership.resourceId, incarnation: ownership.incarnation, accessVersion: ownership.accessVersion, operation: 'metadata', payloadDigest: commandDigest, recovery: { payload: JSON.stringify({ previewToken: input.previewToken }) } };
    const { execution, reservations } = this.#execution(authority);
    let reserved = await reservations.reserve(intent);
    if (!reserved.ok && this.#input.reconcileStale) {
      const healed = await this.#input.reconcileStale();
      if (healed > 0) reserved = await reservations.reserve(intent);
    }
    if (!reserved.ok) {
      // Wait boundedly when an active save/publish/share briefly holds this resource's lock.
      for (const delayMs of [300, 500, 750, 1000, 1250]) {
        const holder = await this.#input.database.prepare(
          'SELECT m.state FROM resource_ownership r JOIN resource_mutations m ON m.operation_id = r.active_operation_id '
          + 'WHERE r.project_id = ? AND r.resource_id = ?',
        ).bind(this.#input.projectId, ownership.resourceId).first<{ state: string }>();
        if (holder?.state !== 'reserved') break;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        reserved = await reservations.reserve(intent);
        if (reserved.ok) break;
      }
    }
    if (!reserved.ok) {
      logTelemetry('warn', 'media.share.reserve_refused', {
        projectId: this.#input.projectId, resourceId: ownership.resourceId, operationId,
      });
      throw new IdentityError('FORBIDDEN');
    }
    const mutation = reserved.mutation;
    let handle: object | null = null;
    let io: MediaExecutionIo | null = null;
    let signing = false;
    try {
      this.#binding(mutation.authority);
      handle = await execution.claim(operationId, mutation.nonce);
      if (!handle)
        throw new IdentityError('FORBIDDEN');
      io = new MediaExecutionIo(execution, handle);
      const document = await this.#input.preview.read(target, ownership, io);
      let referenced: ReturnType<typeof mediaReferences>;
      try {
        referenced = mediaReferences(document);
      } catch {
        throw new IdentityError('INVALID_REQUEST');
      }
      const assets: IMediaSharedAsset[] = [];
      for (const reference of referenced) {
        const saved = await this.#target(reference);
        if ((await this.#assets.publication(saved.asset.projectId, saved.asset.resourceId))?.state === 'published')
          continue;
        const challenge = { intent: { ...intent, resourceId: saved.ownership.resourceId, incarnation: saved.ownership.incarnation, accessVersion: saved.ownership.accessVersion }, ownership: saved.ownership };
        const check = authority.consume(await authority.prepare(challenge), challenge);
        this.#binding(check);
        assets.push({ resourceId: saved.asset.resourceId, incarnation: saved.ownership.incarnation, accessVersion: saved.ownership.accessVersion, version: saved.asset.savedVersion, sha256: saved.asset.sha256 });
      }
      let grant: string | null = null;
      if (assets.length > 0) {
        signing = true;
        grant = await execution.step(handle, 'media-share-sign', await digest(assets), async (checkpoint) => {
          checkpoint();
          const value = await this.#input.preview!.grants.issue({ operationId, nonce: mutation.nonce, previewToken: input.previewToken, expiresAtMs: input.expiresAtMs, assets }, checkpoint);
          checkpoint();
          return { confirmed: true, value };
        });
      }
      await (io.steps === 0 ? execution.abortBeforeSteps(handle) : execution.finish(handle)); handle = null;
      if (!await reservations.complete(operationId, mutation.nonce))
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { grant };
    } catch (error) {
      logTelemetry('warn', 'media.share.error', {
        projectId: this.#input.projectId, resourceId: ownership.resourceId, operationId, signing, steps: io?.steps ?? 0, error: safeErrorOf(error),
      });
      await this.#releaseOrFence(
        execution, reservations, operationId, mutation.nonce, handle, io?.steps ?? 0, !signing,
        'Definite media share refusal before lease signing; zero R2 writes',
      );
      throw error;
    }
  }
}
