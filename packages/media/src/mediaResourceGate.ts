import type { IMediaResourceTarget } from '@mosetta/content/media';
import { ProjectCataloguePolicy } from '@mosetta/identity';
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
import { MediaAuthError, MediaConfigError, MediaUnavailableError } from './errors';
import { MediaValidator } from './mediaValidation';
import type { IMediaStorageBinding } from './storageModel';

export interface IMediaSavedTarget {
  readonly asset: IMediaSavedRecord;
  readonly ownership: IResourceOwnership;
}

export interface IMediaResourceGateConfig {
  readonly database: ISqlDatabase;
  readonly projectId: string;
  readonly authority: ResourceReservationAuthority | null;
  readonly continuations: IdentityContinuations;
  readonly storage: IMediaStorageBinding;
  readonly now?: () => number;
}

/**
 * Shared authority, clock, catalogue-epoch binding fence, and SQL repository gate
 * consumed by upload, publish, read, and preview-share media workflows.
 */
export class MediaResourceGate {
  readonly database: ISqlDatabase;

  readonly projectId: string;

  readonly storage: IMediaStorageBinding;

  readonly tickets: SqlMediaUploads;

  readonly assets: SqlMediaResources;

  readonly ownership: SqlResourceOwnership;

  readonly #authority: ResourceReservationAuthority | null;

  readonly #continuations: IdentityContinuations;

  readonly #now: () => number;

  constructor(config: IMediaResourceGateConfig) {
    this.database = config.database;
    this.projectId = config.projectId;
    this.storage = config.storage;
    this.tickets = new SqlMediaUploads(config.database);
    this.assets = new SqlMediaResources(config.database);
    this.ownership = new SqlResourceOwnership(config.database);
    this.#authority = config.authority;
    this.#continuations = config.continuations;
    this.#now = config.now ?? Date.now;
  }

  static digest(value: unknown): Promise<string> {
    return ProjectCataloguePolicy.hash(JSON.stringify(value));
  }

  nowMs(): number {
    const at = this.#now();
    if (!Number.isSafeInteger(at) || at < 0) {
      throw new MediaConfigError('Media resource clock returned an invalid timestamp');
    }
    return at;
  }

  requireAuthority(): ResourceReservationAuthority {
    if (!this.#authority) {
      throw MediaAuthError.invalidPass('Media operation requires an authenticated caller');
    }
    return this.#authority;
  }

  sealContinuation(proof: IResourceAuthorityCheck['proof']): ReturnType<IdentityContinuations['seal']> {
    return this.#continuations.seal(proof, this.projectId);
  }

  assertBinding(
    check: IResourceAuthorityCheck,
    source?: Pick<IMediaSavedRecord, 'sourceKey' | 'sourceGeneration'>,
  ): void {
    const at = this.nowMs();
    if (check.proof.expiresAt * 1000 <= at) {
      throw MediaAuthError.invalidPass('Caller access pass expired during media operation');
    }
    const deadlineExpired = check.sourceDeadlineMs <= at
      || (check.cacheable && check.decisionDeadlineMs <= at);
    const storageMismatch = this.storage.projectId !== this.projectId
      || check.catalogue.sourceKey !== this.storage.sourceKey
      || check.catalogue.sourceGeneration !== this.storage.sourceGeneration;
    const sourceMismatch = Boolean(
      source && (
        source.sourceKey !== this.storage.sourceKey
        || source.sourceGeneration !== this.storage.sourceGeneration
      ),
    );
    if (deadlineExpired || storageMismatch || sourceMismatch) {
      throw new MediaUnavailableError('Media catalogue or storage binding changed during operation');
    }
  }

  assertTicketUnexpired(ticket: IMediaTicketRecord): void {
    if (ticket.expiresAtMs <= this.nowMs()) {
      throw MediaAuthError.invalidPass('Media upload ticket has expired');
    }
  }

  async loadLiveTarget(input: IMediaResourceTarget): Promise<IMediaSavedTarget> {
    MediaValidator.assertTargetInput(input);
    const [asset, ownership] = await Promise.all([
      this.assets.saved(this.projectId, input.resourceId),
      this.ownership.read(this.projectId, input.resourceId),
    ]);
    if (
      !asset
      || !ownership
      || ownership.kind !== 'media'
      || ownership.state !== 'live'
      || asset.incarnation !== input.incarnation
      || ownership.incarnation !== input.incarnation
      || ownership.scopeId === null
    ) {
      throw MediaAuthError.forbidden('Target media resource is missing or no longer live');
    }
    return { asset, ownership };
  }

  async authorize(
    authority: ResourceReservationAuthority,
    intent: IResourceMutationIntent,
    ownership: IResourceOwnership,
  ): Promise<IResourceAuthorityCheck> {
    const challenge = { intent, ownership };
    const check = authority.consume(await authority.prepare(challenge), challenge);
    this.assertBinding(check);
    return check;
  }

  async continuationAuthority(ticket: IMediaTicketRecord): Promise<ResourceReservationAuthority> {
    const proofDigest = await MediaResourceGate.digest(ticket.continuation.proof);
    if (
      proofDigest !== ticket.ownerProofDigest
      || ticket.ownerPersonId !== ticket.continuation.proof.personId
      || ticket.expiresAtMs > ticket.continuation.expiresAtMs
    ) {
      throw new MediaUnavailableError('Stored media upload ticket continuation is inconsistent');
    }
    const base = this.requireAuthority();
    return new ResourceReservationAuthority(async (challenge) => {
      const check = base.consume(await base.prepare(challenge), challenge);
      await this.#continuations.allow(ticket.continuation, check.proof, {
        projectId: this.projectId,
        permission: 'content.edit',
        scopeId: ticket.scopeId,
      });
      return check;
    });
  }
}
