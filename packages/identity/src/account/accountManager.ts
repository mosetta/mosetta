import { AccessPassPolicy } from '../access/policy';
import { IdentityError } from '../errors/identityError';
import { GrantCeilings } from '../grants/ceilings';
import { IdentityValidation } from '../validation';
import type { IAccessProof } from '../access/model';
import type { IProjectAllowance } from '../authorization/policy';
import type { AccessPassVerifier } from '../access/accessPass';
import type { CurrentIdentity } from '../authorization/currentIdentity';
import type { IIdentityDirectory, IIdentityPerson } from '../server/identityService';
import type { IIdentityAccountCursor, IIdentityAccountFamilies, IIdentityAccountFamily, IIdentityAccountRecords } from './model';
import type { TIdentityVerifiedUse } from './activity';

/** Global session+self account management. Project roles never promote a program into this port. */
export class IdentityAccountManager {
  private readonly verifier: AccessPassVerifier;

  private readonly identity: CurrentIdentity;

  private readonly records: IIdentityAccountRecords;

  private readonly directory: IIdentityDirectory;

  private readonly observed?: TIdentityVerifiedUse;

  constructor(
    ...args: [
      verifier: AccessPassVerifier,
      identity: CurrentIdentity,
      records: IIdentityAccountRecords,
      directory: IIdentityDirectory,
      observed?: TIdentityVerifiedUse,
    ]
  ) {
    const [verifier, identity, records, directory, observed] = args;
    this.verifier = verifier;
    this.identity = identity;
    this.records = records;
    this.directory = directory;
    this.observed = observed;
  }

  async actor(token: string): Promise<{ readonly proof: IAccessProof; readonly person: IIdentityPerson }> {
    const proof = await this.verifier.verify(token);
    if (proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    const current = await this.identity.read(proof);
    const person = IdentityValidation.extractPerson(await this.directory.person(proof.personId), proof.personId);
    if (!person) throw new IdentityError('INVALID_PASS');
    await this.observed?.(proof, current.checkedAtMs);
    return { proof, person };
  }

  async list(token: string, before?: IIdentityAccountCursor): Promise<{ readonly proof: IAccessProof; readonly person: IIdentityPerson } & IIdentityAccountFamilies> {
    const actor = await this.actor(token);
    return { ...actor, ...await this.records.list(actor.proof, before) };
  }

  async readProgram(token: string, id: string): Promise<IIdentityAccountFamily | null> {
    if (!AccessPassPolicy.text(id, 512)) throw new IdentityError('INVALID_REQUEST');
    if (typeof this.records.read !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const actor = await this.actor(token);
    const family = await this.records.read(actor.proof, id);
    return family?.kind === 'program' ? family : null;
  }

  async revoke(token: string, id: string): Promise<boolean> {
    if (!AccessPassPolicy.text(id, 512)) throw new IdentityError('INVALID_REQUEST');
    const actor = await this.actor(token);
    return this.records.revoke(actor.proof, id);
  }

  async dismiss(token: string, id: string): Promise<boolean> {
    if (!AccessPassPolicy.text(id, 512)) throw new IdentityError('INVALID_REQUEST');
    if (typeof this.records.dismiss !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const actor = await this.actor(token);
    return this.records.dismiss(actor.proof, id);
  }

  async dismissEnded(token: string, kind: 'session' | 'program'): Promise<number> {
    if (kind !== 'session' && kind !== 'program') throw new IdentityError('INVALID_REQUEST');
    if (typeof this.records.dismissEnded !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const actor = await this.actor(token);
    return this.records.dismissEnded(actor.proof, kind);
  }

  async updateProgramCeiling(token: string, id: string, ceiling: readonly IProjectAllowance[]): Promise<boolean> {
    if (!AccessPassPolicy.text(id, 512)) throw new IdentityError('INVALID_REQUEST');
    const parsed = GrantCeilings.parse(ceiling);
    if (!parsed?.length) throw new IdentityError('INVALID_REQUEST');
    if (typeof this.records.updateProgramCeiling !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const actor = await this.actor(token);
    return this.records.updateProgramCeiling(actor.proof, id, parsed);
  }
}
