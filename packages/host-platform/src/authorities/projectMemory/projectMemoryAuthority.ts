import { AccessPolicy } from '@mosetta/identity/authorization';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { AccessPassVerifier, CurrentProjectAccess, IAccessProof, IProjectMutationAccess } from '@mosetta/identity';
import { ResourceReservationAuthority } from '@mosetta/tenancy';
import type { IResourceAuthorityCheck, IResourceAuthorityChallenge, IResourceOwnership } from '@mosetta/tenancy';
import type { IRootSourcePolicySeal } from '../../bridges/sourcePolicyPort';

export class ProjectMemoryScopeDenied extends IdentityError {
  constructor() {
    super('FORBIDDEN');
  }
}

export interface IProjectMemoryCheck extends IResourceAuthorityCheck {
  readonly sourcePolicy: IRootSourcePolicySeal & { readonly slot: 'content' | 'platform' };
}

/** Root-only source admission closure, created after actual source/SRI materialization. Data alone is not proof. */
export interface IProjectMemorySource {
  readonly slot: 'content' | 'platform';
  readonly seal: IRootSourcePolicySeal;
  check(): Promise<void>;
}

export interface IProjectMemoryPrimaryRead {
  confirm(ownership: IResourceOwnership, check: IProjectMemoryCheck): Promise<boolean>;
  confirmBatch?(ownerships: readonly IResourceOwnership[], check: IProjectMemoryCheck): Promise<ReadonlySet<string>>;
}

export interface IProjectMemoryBatchReadLease {
  readonly lease: IProjectMemoryLease;
  readonly allowed: ReadonlySet<string>;
  readonly canDelete: (scopeId: string) => boolean;
}

export interface IProjectMemoryLease {
  readonly check: IProjectMemoryCheck;
  readonly deadlineMs: number;
  checkpoint(): void;
}

interface IProjectMemoryAuthorityState {
  readonly projectId: string;
  readonly token: string;
  readonly verifier: AccessPassVerifier;
  readonly current: Pick<CurrentProjectAccess, 'readForMutation'>;
  readonly proof: IAccessProof;
  readonly original: IProjectMutationAccess;
  readonly source: IProjectMemorySource;
}

/** One selected original pass, one actual project and one bounded source window per invocation. */
export class ProjectMemoryAuthority {
  readonly projectId: string;

  readonly mutations: ResourceReservationAuthority;

  readonly #state: Omit<IProjectMemoryAuthorityState, 'projectId'>;

  #initialReadAvailable = true;

  private constructor(state: IProjectMemoryAuthorityState) {
    this.projectId = state.projectId;
    this.#state = {
      token: state.token,
      verifier: state.verifier,
      current: state.current,
      proof: state.proof,
      original: state.original,
      source: state.source,
    };
    this.mutations = new ResourceReservationAuthority(async (challenge) => (await this.mutation(challenge)).check);
  }

  static async bind(
    ...args: [
      projectId: string,
      token: string,
      verifier: AccessPassVerifier,
      current: Pick<CurrentProjectAccess, 'readForMutation'>,
      source: IProjectMemorySource,
    ]
  ): Promise<ProjectMemoryAuthority> {
    const [projectId, token, verifier, current, source] = args;
    const proof = await verifier.verify(token);
    const [, original] = await Promise.all([
      source.check(),
      current.readForMutation(proof, projectId),
    ]);
    const result = new ProjectMemoryAuthority({ projectId, token, verifier, current, proof, original, source });
    result.checkpoint();
    return result;
  }

  get personId(): string {
    return this.#state.proof.personId;
  }

  checkpoint(): void {
    const now = Date.now();
    if (this.#state.proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    if (this.#state.original.sourceExpiresAtMs <= now
      || (this.#state.original.current.cacheable && this.#state.original.current.expiresAtMs <= now)) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private async authorizeWithCurrent(
    ownership: IResourceOwnership | null,
    permissions: readonly { permission: string; scopeId: string }[],
  ): Promise<{ readonly lease: IProjectMemoryLease; readonly current: IProjectMutationAccess['current'] }> {
    try {
      return await this.authorizeChecked(ownership, permissions);
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private async authorize(ownership: IResourceOwnership | null, permissions: readonly { permission: string; scopeId: string }[]): Promise<IProjectMemoryLease> {
    return (await this.authorizeWithCurrent(ownership, permissions)).lease;
  }

  private async buildReadLease(
    proof: IAccessProof,
    latest: IProjectMutationAccess,
  ): Promise<{ readonly lease: IProjectMemoryLease; readonly current: IProjectMutationAccess['current'] }> {
    const check: IProjectMemoryCheck = {
      proof,
      catalogue: latest.catalogue,
      accessRevision: latest.current.accessRevision,
      checkedAtMs: latest.current.checkedAtMs,
      decisionDeadlineMs: Math.min(latest.current.expiresAtMs, this.#state.original.current.cacheable ? this.#state.original.current.expiresAtMs : Number.MAX_SAFE_INTEGER),
      sourceDeadlineMs: Math.min(latest.sourceExpiresAtMs, this.#state.original.sourceExpiresAtMs),
      cacheable: latest.current.cacheable,
      ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(latest.current.may)),
      sourcePolicy: { slot: this.#state.source.slot, ...this.#state.source.seal },
    };
    const deadlineMs = Math.min(proof.expiresAt * 1000, check.sourceDeadlineMs, check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER);
    const checkpoint = (): void => {
      this.checkpoint();
      if (deadlineMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    };
    checkpoint();
    return { lease: { check, deadlineMs, checkpoint }, current: latest.current };
  }

  private async authorizeChecked(
    ownership: IResourceOwnership | null,
    permissions: readonly { permission: string; scopeId: string }[],
  ): Promise<{ readonly lease: IProjectMemoryLease; readonly current: IProjectMutationAccess['current'] }> {
    this.#initialReadAvailable = false;
    this.checkpoint();
    if (ownership && (ownership.projectId !== this.projectId || ownership.state !== 'live' || ownership.scopeId === null)) throw new IdentityError('FORBIDDEN');
    await this.#state.source.check();
    this.checkpoint();
    const proof = await this.#state.verifier.verify(this.#state.token);
    this.checkpoint();
    if (JSON.stringify(proof) !== JSON.stringify(this.#state.proof)) throw new IdentityError('INVALID_PASS');
    const latest = await this.#state.current.readForMutation(proof, this.projectId);
    this.checkpoint();
    await this.#state.source.check();
    this.checkpoint();
    if (JSON.stringify(latest.catalogue) !== JSON.stringify(this.#state.original.catalogue)) throw new IdentityError('FORBIDDEN');
    const policy = new AccessPolicy(this.projectId, latest.current.scopeIds);
    if (permissions.some((one) => !policy.can(latest.current, one.permission, one.scopeId))) throw new ProjectMemoryScopeDenied();
    return this.buildReadLease(proof, latest);
  }

  /** One fresh authorization cycle + one O(1) SQL primary batch confirmation for read listings. */
  async authorizeReadBatch(
    ownerships: readonly IResourceOwnership[],
    primary: IProjectMemoryPrimaryRead,
  ): Promise<IProjectMemoryBatchReadLease> {
    const canReuseInitial = this.#initialReadAvailable && primary.confirmBatch !== undefined;
    this.#initialReadAvailable = false;
    const { lease, current } = canReuseInitial
      ? await this.buildReadLease(this.#state.proof, this.#state.original)
      : await this.authorizeWithCurrent(null, []);
    const policy = new AccessPolicy(this.projectId, current.scopeIds);
    const canDelete = (scopeId: string): boolean => policy.can(current, 'content.delete', scopeId);
    const candidates = ownerships.filter((held) => (
      held.projectId === this.projectId && held.state === 'live' && held.scopeId !== null
      && policy.can(current, 'content.read', held.scopeId)
    ));
    if (candidates.length === 0) {
      lease.checkpoint();
      return { lease, allowed: new Set(), canDelete };
    }
    let allowed: ReadonlySet<string>;
    if (primary.confirmBatch) {
      allowed = await primary.confirmBatch(candidates, lease.check);
    } else {
      const results = await Promise.all(candidates.map((held) => primary.confirm(held, lease.check)));
      allowed = new Set(candidates.filter((_, idx) => results[idx]).map((held) => held.resourceId));
    }
    lease.checkpoint();
    return { lease, allowed, canDelete };
  }

  validate(): Promise<IProjectMemoryLease> {
    return this.authorize(null, []);
  }

  createScope(scopeId: string): Promise<IProjectMemoryLease> {
    return this.authorize({
      projectId: this.projectId, resourceId: 'unallocated', incarnation: 'unallocated', accessVersion: 1,
      kind: 'project-resource', lookupKey: 'unallocated', scopeId, state: 'live',
    }, [{ permission: 'content.edit', scopeId }]);
  }

  async read(ownership: IResourceOwnership, primary: IProjectMemoryPrimaryRead): Promise<IProjectMemoryLease> {
    if (ownership.scopeId === null) throw new ProjectMemoryScopeDenied();
    const lease = await this.authorize(ownership, [{ permission: 'content.read', scopeId: ownership.scopeId }]);
    const allowed = await primary.confirm(ownership, lease.check);
    lease.checkpoint();
    if (!allowed) throw new IdentityError('FORBIDDEN');
    return lease;
  }

  async mayDelete(ownership: IResourceOwnership): Promise<boolean> {
    if (ownership.scopeId === null) return false;
    try {
      await this.authorize(ownership, [{ permission: 'content.delete', scopeId: ownership.scopeId }]);
      return true;
    } catch (error) {
      if (error instanceof ProjectMemoryScopeDenied) return false;
      throw error;
    }
  }

  async settlement(challenge: IResourceAuthorityChallenge): Promise<IProjectMemoryCheck> {
    const check = this.mutations.consume(await this.mutations.prepare(challenge), challenge);
    if (!check.sourcePolicy || check.sourcePolicy.slot !== this.#state.source.slot) throw new IdentityError('FORBIDDEN');
    return { ...check, sourcePolicy: { ...check.sourcePolicy, slot: this.#state.source.slot } };
  }

  async mutation({ intent, ownership }: IResourceAuthorityChallenge): Promise<IProjectMemoryLease> {
    if (intent.projectId !== ownership.projectId || intent.resourceId !== ownership.resourceId || intent.incarnation !== ownership.incarnation
      || intent.accessVersion !== ownership.accessVersion || ownership.scopeId === null) throw new IdentityError('FORBIDDEN');
    const permission = intent.operation === 'delete' ? 'content.delete' : intent.operation === 'move' ? 'resource.move' : 'content.edit';
    const required = [{ permission, scopeId: ownership.scopeId }];
    if (intent.operation === 'move') {
      if (!intent.move) throw new IdentityError('FORBIDDEN');
      required.push({ permission, scopeId: intent.move.scopeId });
    }
    const envelope: unknown = intent.recovery.payload ? JSON.parse(intent.recovery.payload) : null;
    if (envelope && typeof envelope === 'object' && 'requireRead' in envelope && envelope.requireRead === true) {
      required.push({ permission: 'content.read', scopeId: ownership.scopeId });
    }
    return this.authorize(ownership, required);
  }
}
