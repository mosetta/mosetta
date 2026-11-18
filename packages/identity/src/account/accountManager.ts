import { AccessPassPolicy } from '../access/policy';
import { IdentityError } from '../errors/identityError';
import type { AccessPassVerifier } from '../access/accessPass';
import type { CurrentIdentity } from '../authorization/currentIdentity';
import type { IIdentityDirectory } from '../server/identityService';
import type { IIdentityAccountCursor, IIdentityAccountRecords } from './model';
import type { TIdentityVerifiedUse } from './activity';

/** Global session+self account management. Project roles never promote a program into this port. */
export class IdentityAccountManager {
  constructor(private readonly verifier: AccessPassVerifier, private readonly identity: CurrentIdentity,
    private readonly records: IIdentityAccountRecords, private readonly directory: IIdentityDirectory,
    private readonly observed?: TIdentityVerifiedUse) {}

  async actor(token: string) {
    const proof = await this.verifier.verify(token);
    if (proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    const current = await this.identity.read(proof);
    const person = await this.directory.person(proof.personId);
    if (!person || person.id !== proof.personId || !AccessPassPolicy.text(person.login, 512) || !AccessPassPolicy.text(person.via, 2048)) throw new IdentityError('INVALID_PASS');
    await this.observed?.(proof, current.checkedAtMs);
    return { proof, person };
  }

  async list(token: string, before?: IIdentityAccountCursor) {
    const actor = await this.actor(token);
    return { ...actor, ...await this.records.list(actor.proof, before) };
  }

  async revoke(token: string, id: string): Promise<boolean> {
    if (!AccessPassPolicy.text(id, 512)) throw new IdentityError('INVALID_REQUEST');
    const actor = await this.actor(token);
    return this.records.revoke(actor.proof, id);
  }
}
