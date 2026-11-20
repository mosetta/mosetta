import { AccessPassPolicy, IdentityAuthorizationCodes, IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityTokens } from '@mosetta/identity';
import type { IIdentityRuntime } from '../http/runtime';

export interface IAccountAttemptStorage {
  readonly sql: { exec<T = Record<string, unknown>>(sql: string, ...params: unknown[]): { toArray(): T[] } };
}
interface IAttempt {
  state_hash: string; person_id: string; session_id: string; client_id: string; redirect_uri: string; verifier: string | null;
  expires_at: number; status: 'pending' | 'uncertain' | 'consumed'; code_hash: string | null;
}
export type TAccountProgramResult = { readonly denied: true } | { readonly denied: false; readonly clientId: string; readonly issuer: string; readonly tokens: IIdentityTokens };

/** Private browser-DO state. No verifier, raw access or refresh is stored in browser state. */
export class IdentityAccountProgramAttempts {
  constructor(private readonly storage: IAccountAttemptStorage, private readonly runtime: IIdentityRuntime,
    private readonly origin: string, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {
    if (new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS account_program_attempts (state_hash TEXT PRIMARY KEY, person_id TEXT NOT NULL, '
      + 'session_id TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, verifier TEXT, expires_at INTEGER NOT NULL, '
      + 'status TEXT NOT NULL, code_hash TEXT)');
  }

  private async actor(token: string) {
    const proof = await this.runtime.verifier.verify(token);
    if (proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    await this.runtime.identity.read(proof);
    return proof;
  }

  /** The enclosing DO serializes this method. Every concurrent tab gets independent state/PKCE. */
  async prepare(token: string, label: string): Promise<{ authorizationUrl: string }> {
    if (!AccessPassPolicy.text(label, 160)) throw new IdentityError('INVALID_REQUEST');
    const actor = await this.actor(token);
    const active = this.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM account_program_attempts WHERE status = \'pending\' AND expires_at > ?', this.now()).toArray()[0];
    if (active.n >= 16) throw new IdentityError('INVALID_REQUEST');
    const verifier = IdentitySecrets.random(), state = IdentitySecrets.random();
    const redirectUri = this.origin + '/account/program/callback';
    const client = await this.runtime.clients.register({ name: label, redirectUris: [redirectUri] });
    const request = await this.runtime.authorization.programRequest({ clientId: client.id, redirectUri,
      challenge: await IdentityAuthorizationCodes.challenge(verifier), state });
    this.storage.sql.exec('INSERT INTO account_program_attempts (state_hash, person_id, session_id, client_id, redirect_uri, verifier, expires_at, status) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, \'pending\')', await IdentitySecrets.hash(state), actor.personId, actor.sessionId, client.id, redirectUri, verifier, request.expiresAt);
    return { authorizationUrl: this.origin + '/authorize?request=' + encodeURIComponent(request.nonce) };
  }

  async complete(token: string, state: string, code: string | null): Promise<TAccountProgramResult> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || code !== null && !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new IdentityError('INVALID_PASS');
    const actor = await this.actor(token), stateHash = await IdentitySecrets.hash(state);
    const row = this.storage.sql.exec<IAttempt>('SELECT * FROM account_program_attempts WHERE state_hash = ?', stateHash).toArray()[0];
    if (!row || row.person_id !== actor.personId || row.session_id !== actor.sessionId || row.expires_at <= this.now()) throw new IdentityError('INVALID_PASS');
    if (row.status !== 'pending' || !row.verifier) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const verifier = row.verifier;
    if (code !== null && !await this.runtime.codes.programBinding(code, row.client_id, row.redirect_uri, await IdentityAuthorizationCodes.challenge(verifier))) throw new IdentityError('INVALID_PASS');
    if (row.expires_at <= this.now()) throw new IdentityError('INVALID_PASS');
    // Durable barrier before the one exchange. Unknown response/restart must not retry it.
    const claimed = this.storage.sql.exec<{ state_hash: string }>('UPDATE account_program_attempts SET status = \'uncertain\', verifier = NULL, code_hash = ? WHERE state_hash = ? AND status = \'pending\' RETURNING state_hash',
      code === null ? null : await IdentitySecrets.hash(code), stateHash).toArray();
    if (claimed.length !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (code === null) {
      this.storage.sql.exec('UPDATE account_program_attempts SET status = \'consumed\' WHERE state_hash = ?', stateHash);
      return { denied: true };
    }
    const tokens = await this.runtime.programs.exchange({ code, clientId: row.client_id, redirectUri: row.redirect_uri, verifier });
    const proof = await this.runtime.verifier.verify(tokens.accessToken);
    const status = await this.runtime.identity.read(proof);
    if (proof.kind !== 'program' || proof.personId !== actor.personId || tokens.sessionId !== proof.sessionId || tokens.expiresAt !== proof.expiresAt
      || status.session.clientId !== row.client_id || tokens.sessionExpiresAt !== status.session.expiresAt) throw new IdentityError('IDENTITY_UNAVAILABLE');
    // Revoking the global session while exchange/signing was in flight cannot reveal a new secret.
    const still = await this.actor(token);
    if (still.personId !== actor.personId || still.sessionId !== actor.sessionId) throw new IdentityError('INVALID_PASS');
    this.storage.sql.exec('UPDATE account_program_attempts SET status = \'consumed\' WHERE state_hash = ?', stateHash);
    // Tokens are not persisted here. Even a lost final HTTP reply does not reveal them again.
    return { denied: false, clientId: row.client_id, issuer: this.origin, tokens };
  }
}
