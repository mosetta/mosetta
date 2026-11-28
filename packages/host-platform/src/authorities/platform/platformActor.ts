import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier, IAccessProof, IIdentityPersonAccess } from '@mosetta/identity';
import { SqlPlatformIdentity } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';

/** Root invocation only. Neither the original credential nor its I/O runner is a module port. */
export class PlatformActor {
  readonly #token: string;

  #proof: IAccessProof | null = null;

  #policyChecked = false;

  readonly source: IRootSourceAdmission;

  private readonly verifier: AccessPassVerifier;

  private readonly database: ISqlDatabase;

  private readonly policies: IRootSourcePolicyPort;

  constructor(
    ...args: [
      token: string,
      verifier: AccessPassVerifier,
      database: ISqlDatabase,
      source: IRootSourceAdmission,
      policies: IRootSourcePolicyPort,
    ]
  ) {
    const [token, verifier, database, source, policies] = args;
    if (source.slot !== 'platform') throw new IdentityError('FORBIDDEN');
    this.#token = token;
    this.verifier = verifier;
    this.database = database;
    this.source = source;
    this.policies = policies;
  }

  async identity(interactive = false): Promise<IIdentityPersonAccess> {
    try {
      let proof = this.#proof;
      if (!proof) {
        proof = await this.verifier.verify(this.#token);
        this.#proof = proof;
      } else if (proof.expiresAt * 1000 <= Date.now()) {
        throw new IdentityError('INVALID_PASS');
      }
      if (interactive && proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
      if (!this.#policyChecked) {
        await this.policies.check(this.source);
        this.#policyChecked = true;
      }
      const person = await new SqlPlatformIdentity(this.database).confirm({ proof, sourcePolicy: this.source.seal }, interactive);
      this.checkpoint();
      return { proof, person };
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  checkpoint(): void {
    if (!this.#proof || this.#proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
  }

  async io<T>(operation: () => Promise<T>, interactive = false): Promise<T> {
    await this.identity(interactive);
    this.checkpoint();
    return operation();
  }
}
