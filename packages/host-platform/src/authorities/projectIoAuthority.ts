import { AccessPolicy } from '@mosetta/identity/authorization';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { AccessPassVerifier, CurrentProjectAccess, IAccessProof, ICurrentProjectAccess } from '@mosetta/identity';
import type { IProjectIoCheck, IProjectIoTarget, TProjectIoPermission } from '@mosetta/tenancy';

/** Root-private project-operation authority. It does not construct fictitious resource ownership. */
export class FixedCredentialProjectAuthority {
  readonly #token: string;

  #originalProof: string | null = null;

  private readonly projectId: string;

  private readonly permission: TProjectIoPermission | null;

  private readonly verifier: AccessPassVerifier;

  private readonly current: CurrentProjectAccess;

  private readonly source?: () => Promise<NonNullable<IProjectIoCheck['sourcePolicy']>>;

  private readonly additional: readonly string[];

  constructor(
    ...args: [
      token: string,
      projectId: string,
      permission: TProjectIoPermission | null,
      verifier: AccessPassVerifier,
      current: CurrentProjectAccess,
      source?: () => Promise<NonNullable<IProjectIoCheck['sourcePolicy']>>,
      additional?: readonly string[],
    ]
  ) {
    const [token, projectId, permission, verifier, current, source, additional = []] = args;
    this.#token = token;
    this.projectId = projectId;
    this.permission = permission;
    this.verifier = verifier;
    this.current = current;
    this.source = source;
    this.additional = additional;
  }

  /** A new post-build/body/sign phase obtains a fresh decision, never renews the signed pass. */
  async read(expected?: Pick<IProjectIoTarget, 'projectId' | 'sourceKey' | 'sourceGeneration'>): Promise<IProjectIoCheck> {
    return (await this.resolve(expected)).check;
  }

  private hasPermission(current: ICurrentProjectAccess, proof: IAccessProof): boolean {
    if (current.personId !== proof.personId || current.sessionId !== proof.sessionId || current.tokenId !== proof.tokenId
      || current.kind !== proof.kind || current.projectId !== this.projectId) return false;
    if (this.permission === 'services.defaults') return current.may.length > 0 && this.additional.length === 0;
    const required = this.permission === null ? this.additional : [this.permission, ...this.additional];
    if (required.length === 0) return false;
    const policy = new AccessPolicy(this.projectId, current.scopeIds);
    return required.every((permission) => policy.can(current, permission, '*'));
  }

  async resolve(expected?: Pick<IProjectIoTarget, 'projectId' | 'sourceKey' | 'sourceGeneration'>): Promise<{ check: IProjectIoCheck; current: ICurrentProjectAccess }> {
    if (expected && expected.projectId !== this.projectId) throw new IdentityError('FORBIDDEN');
    const proof = await this.verifier.verify(this.#token);
    const key = JSON.stringify(proof);
    if (this.#originalProof !== null && this.#originalProof !== key) throw new IdentityError('INVALID_PASS');
    this.#originalProof = key;
    const sourcePolicy = await this.source?.();
    const result = await this.current.readForMutation(proof, this.projectId);
    const current = result.current;
    if (!this.hasPermission(current, proof)) throw new IdentityError('FORBIDDEN');
    if (expected && (result.catalogue.sourceKey !== expected.sourceKey || result.catalogue.sourceGeneration !== expected.sourceGeneration)) {
      throw new IdentityError('FORBIDDEN');
    }
    const check = {
      proof,
      catalogue: result.catalogue,
      accessRevision: current.accessRevision,
      checkedAtMs: current.checkedAtMs,
      decisionDeadlineMs: current.expiresAtMs,
      sourceDeadlineMs: result.sourceExpiresAtMs,
      cacheable: current.cacheable,
      ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(current.may)),
      ...(sourcePolicy ? { sourcePolicy } : {}),
    };
    return { check, current };
  }
}
