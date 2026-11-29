import { IdentityError } from '../errors/identityError';
import { IdentityAuthorizationCodes } from './authorizationCodes';
import { IdentitySessionManager } from '../sessions/sessionManager';
import { AccessPassPolicy } from '../access/policy';
import { IdentityValidation } from '../validation';
import type { TIdentityClock } from '../access/model';
import type { IIdentitySessions, IIdentityTokens } from '../sessions/model';
import type { IIdentityCode, TIdentityCodeMode } from './model';

export interface IIdentityCodeExchange {
  readonly code: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly verifier: string;
}

/** Browser exchange and public program exchange can never choose each other's session kind. */
export class IdentityCodeExchange {
  private readonly codes: IdentityAuthorizationCodes;

  private readonly sessions: IIdentitySessions;

  private readonly manager: IdentitySessionManager;

  private readonly now: TIdentityClock;

  constructor(
    ...args: [
      codes: IdentityAuthorizationCodes,
      sessions: IIdentitySessions,
      manager: IdentitySessionManager,
      now?: TIdentityClock,
    ]
  ) {
    const [codes, sessions, manager, now = AccessPassPolicy.now] = args;
    this.codes = codes;
    this.sessions = sessions;
    this.manager = manager;
    this.now = now;
  }

  private async consume(input: IIdentityCodeExchange, mode: TIdentityCodeMode): Promise<IIdentityCode> {
    if (!IdentityValidation.isPlainObject(input)
      || !IdentityValidation.hasOnlyKeys(input, ['code', 'clientId', 'redirectUri', 'verifier'])) throw new IdentityError('INVALID_PASS');
    const record = await this.codes.consume(input.code, input.clientId, input.redirectUri, input.verifier, mode);
    const parent = await this.sessions.read(record.sessionId);
    if (!parent || parent.id !== record.sessionId || parent.personId !== record.personId || parent.kind !== 'session'
      || parent.revokedAt !== null || parent.expiresAt <= this.now()) throw new IdentityError('INVALID_PASS');
    return record;
  }

  /** Private server transport only: the receiving host already proved possession of the PKCE verifier. */
  async browser(input: IIdentityCodeExchange): Promise<IIdentityTokens> {
    const record = await this.consume(input, 'browser');
    return this.manager.branch(record.sessionId, record.personId);
  }

  /** Public OAuth clients receive independent program families with only the approved ceiling. */
  async program(input: IIdentityCodeExchange): Promise<IIdentityTokens> {
    const record = await this.consume(input, 'program');
    if (record.ceiling === null) throw new IdentityError('INVALID_PASS');
    return this.manager.openProgram(record);
  }
}
