import { CurrentIdentity, IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier, IAccessProof, IIdentityPersonAccess } from '@mosetta/identity';
import { SqlIdentitySessions, SqlPlatformIdentity, SqlRegistry } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';

/** Root invocation only. Neither the original credential nor its I/O runner is a module port. */
export class PlatformActor {
  readonly #token: string;

  #originalProof: string | null = null;

  #proof: IAccessProof | null = null;

  constructor(token: string, private readonly verifier: AccessPassVerifier, private readonly database: ISqlDatabase,
    readonly source: IRootSourceAdmission, private readonly policies: IRootSourcePolicyPort) {
    if (source.slot !== 'platform') throw new IdentityError('FORBIDDEN');
    this.#token = token;
  }

  async identity(interactive = false): Promise<IIdentityPersonAccess> {
    try {
      const proof = await this.verifier.verify(this.#token);
      const key = JSON.stringify(proof);
      if (this.#originalProof !== null && key !== this.#originalProof) throw new IdentityError('INVALID_PASS');
      this.#originalProof = key;
      this.#proof = proof;
      if (interactive && proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
      const sessions = new SqlIdentitySessions(this.database);
      await new CurrentIdentity(sessions, sessions).read(proof);
      const person = await new SqlRegistry(this.database).user({ id: proof.personId });
      if (!person || person.id !== proof.personId) throw new IdentityError('INVALID_PASS');
      await this.policies.check(this.source);
      await new SqlPlatformIdentity(this.database).confirm({ proof, sourcePolicy: this.source.seal }, interactive);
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
    // No await between the original deadline check and starting the physical operation.
    this.checkpoint();
    return operation();
  }
}
