import { IdentityError } from '../errors/identityError';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { IdentityCodeExchange } from '../codes/codeExchange';
import { IdentitySessionManager } from '../sessions/sessionManager';
import { IdentityOAuthClients } from './clients';
import type { IIdentityCodeExchange } from '../codes/codeExchange';
import type { IIdentitySessions, IIdentityTokens } from '../sessions/model';

/** Public OAuth exchanges accept program families bound to the registered client only. */
export class IdentityProgramTokens {
  constructor(
    private readonly clients: IdentityOAuthClients,
    private readonly codes: IdentityCodeExchange,
    private readonly sessions: IIdentitySessions,
    private readonly manager: IdentitySessionManager,
  ) {}

  async exchange(input: IIdentityCodeExchange): Promise<IIdentityTokens> {
    const client = await this.clients.read(input?.clientId);
    if (!client || !client.grantTypes.includes('authorization_code') || !client.redirectUris.includes(input.redirectUri)) throw new IdentityError('INVALID_PASS');
    return this.codes.program(input);
  }

  async refresh(clientId: string, token: string): Promise<IIdentityTokens> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new IdentityError('INVALID_PASS');
    const client = await this.clients.read(clientId);
    if (!client || !client.grantTypes.includes('refresh_token')) throw new IdentityError('INVALID_PASS');
    const family = await this.sessions.readRefresh(await IdentitySecrets.hash(token));
    if (!family || family.kind !== 'program' || family.clientId !== client.id) throw new IdentityError('INVALID_PASS');
    const tokens = await this.manager.refresh(token);
    if (tokens.sessionId !== family.id) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return tokens;
  }
}
