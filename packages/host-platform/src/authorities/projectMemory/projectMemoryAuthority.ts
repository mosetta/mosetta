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
export interface IProjectMemoryPrimaryRead { confirm(ownership: IResourceOwnership, check: IProjectMemoryCheck): Promise<boolean> }
export interface IProjectMemoryLease {
  readonly check: IProjectMemoryCheck; readonly deadlineMs: number;
  checkpoint(): void;
}

/** One selected original pass, one actual project and one bounded source window per invocation. */
export class ProjectMemoryAuthority {
  readonly mutations: ResourceReservationAuthority;

  private constructor(readonly projectId: string, private readonly token: string, private readonly verifier: AccessPassVerifier,
    private readonly current: Pick<CurrentProjectAccess, 'readForMutation'>, private readonly proof: IAccessProof,
    private readonly original: IProjectMutationAccess, private readonly source: IProjectMemorySource) {
    this.mutations = new ResourceReservationAuthority(async (challenge) => (await this.mutation(challenge)).check);
  }

  static async bind(projectId: string, token: string, verifier: AccessPassVerifier, current: Pick<CurrentProjectAccess, 'readForMutation'>,
    source: IProjectMemorySource): Promise<ProjectMemoryAuthority> {
    const proof = await verifier.verify(token);
    await source.check();
    const original = await current.readForMutation(proof, projectId);
    await source.check();
    const result = new ProjectMemoryAuthority(projectId, token, verifier, current, proof, original, source);
    result.checkpoint();
    return result;
  }

  get personId(): string {
    return this.proof.personId;
  }

  checkpoint(): void {
    const now = Date.now();
    if (this.proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    if (this.original.sourceExpiresAtMs <= now || this.original.current.cacheable && this.original.current.expiresAtMs <= now) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  private async authorize(ownership: IResourceOwnership | null, permissions: readonly { permission: string; scopeId: string }[]): Promise<IProjectMemoryLease> {
    try {
      return await this.authorizeChecked(ownership, permissions);
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private async authorizeChecked(ownership: IResourceOwnership | null, permissions: readonly { permission: string; scopeId: string }[]): Promise<IProjectMemoryLease> {
    this.checkpoint();
    if (ownership && (ownership.projectId !== this.projectId || ownership.state !== 'live' || ownership.scopeId === null)) throw new IdentityError('FORBIDDEN');
    await this.source.check();
    this.checkpoint();
    const proof = await this.verifier.verify(this.token);
    this.checkpoint();
    if (JSON.stringify(proof) !== JSON.stringify(this.proof)) throw new IdentityError('INVALID_PASS');
    const latest = await this.current.readForMutation(proof, this.projectId);
    this.checkpoint();
    await this.source.check();
    this.checkpoint();
    if (JSON.stringify(latest.catalogue) !== JSON.stringify(this.original.catalogue)) throw new IdentityError('FORBIDDEN');
    const policy = new AccessPolicy(this.projectId, latest.current.scopeIds);
    if (permissions.some((one) => !policy.can(latest.current, one.permission, one.scopeId))) throw new ProjectMemoryScopeDenied();
    const check: IProjectMemoryCheck = { proof, catalogue: latest.catalogue, accessRevision: latest.current.accessRevision,
      checkedAtMs: latest.current.checkedAtMs, decisionDeadlineMs: Math.min(latest.current.expiresAtMs, this.original.current.cacheable ? this.original.current.expiresAtMs : Number.MAX_SAFE_INTEGER),
      sourceDeadlineMs: Math.min(latest.sourceExpiresAtMs, this.original.sourceExpiresAtMs), cacheable: latest.current.cacheable,
      ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(latest.current.may)), sourcePolicy: { slot: this.source.slot, ...this.source.seal } };
    const deadlineMs = Math.min(proof.expiresAt * 1000, check.sourceDeadlineMs, check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER);
    const checkpoint = () => {
      this.checkpoint(); if (deadlineMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    };
    checkpoint();
    return { check, deadlineMs, checkpoint };
  }

  validate(): Promise<IProjectMemoryLease> {
    return this.authorize(null, []);
  }

  createScope(scopeId: string): Promise<IProjectMemoryLease> {
    return this.authorize({ projectId: this.projectId, resourceId: 'unallocated', incarnation: 'unallocated', accessVersion: 1,
      kind: 'project-resource', lookupKey: 'unallocated', scopeId, state: 'live', activeOperationId: null }, [{ permission: 'content.edit', scopeId }]);
  }

  async read(ownership: IResourceOwnership, primary: IProjectMemoryPrimaryRead): Promise<IProjectMemoryLease> {
    if (ownership.activeOperationId !== null || ownership.scopeId === null) throw new ProjectMemoryScopeDenied();
    const lease = await this.authorize(ownership, [{ permission: 'content.read', scopeId: ownership.scopeId }]);
    const allowed = await primary.confirm(ownership, lease.check);
    lease.checkpoint();
    if (!allowed) throw new IdentityError('FORBIDDEN');
    return lease;
  }

  async mayDelete(ownership: IResourceOwnership): Promise<boolean> {
    if (ownership.scopeId === null) return false;
    try {
      await this.authorize(ownership, [{ permission: 'content.delete', scopeId: ownership.scopeId }]); return true;
    } catch (error) {
      if (error instanceof ProjectMemoryScopeDenied) return false; throw error;
    }
  }

  async settlement(challenge: IResourceAuthorityChallenge): Promise<IProjectMemoryCheck> {
    const check = this.mutations.consume(await this.mutations.prepare(challenge), challenge);
    if (!check.sourcePolicy || check.sourcePolicy.slot !== this.source.slot) throw new IdentityError('FORBIDDEN');
    return { ...check, sourcePolicy: { ...check.sourcePolicy, slot: this.source.slot } };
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
    // This envelope is generated by Root from its validated command, never forwarded module metadata.
    const envelope: unknown = intent.recovery.payload ? JSON.parse(intent.recovery.payload) : null;
    if (envelope && typeof envelope === 'object' && 'requireRead' in envelope && envelope.requireRead === true) required.push({ permission: 'content.read', scopeId: ownership.scopeId });
    return this.authorize(ownership, required);
  }
}
