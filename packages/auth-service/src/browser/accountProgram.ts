import { AccessPassPolicy, IdentityAuthorizationCodes, IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IAccessProof, IIdentityTokens } from '@mosetta/identity';
import type { IIdentityRuntime } from '../http/runtime';
import { AuthHttpProtocol } from '../http/httpProtocol';
import {
  ACCOUNT_PROGRAM_ATTEMPTS_SCHEMA,
  MemoryAccountAttemptStorage,
  SqlAccountAttemptStorage,
  SyncSqlAccountAttemptStorage,
  isSyncSqlStorage,
  syncAccountAttemptStorageOf,
} from './accountProgramStorage';
import type {
  IAccountAttemptInsert,
  IAccountAttemptRow,
  IAccountAttemptStorage,
  ISyncSqlAccountAttemptStorage,
  TAccountAttemptStorageInput,
} from './accountProgramStorage';

export {
  ACCOUNT_PROGRAM_ATTEMPTS_SCHEMA,
  MemoryAccountAttemptStorage,
  SqlAccountAttemptStorage,
  SyncSqlAccountAttemptStorage,
  syncAccountAttemptStorageOf,
};
export type {
  IAccountAttemptInsert,
  IAccountAttemptRow,
  IAccountAttemptStorage,
  ISyncSqlAccountAttemptStorage,
  TAccountAttemptStorageInput,
};

export type TAccountProgramResult
  = | { readonly denied: true }
    | { readonly denied: false; readonly clientId: string; readonly issuer: string; readonly tokens: IIdentityTokens };

interface IVerifiedPendingAttempt {
  readonly row: IAccountAttemptRow;
  readonly verifier: string;
}

/** Stateless, slot-keyed account program authorization attempts with SQL CAS single-use barrier. */
export class IdentityAccountProgramAttempts {
  private readonly storage: IAccountAttemptStorage;

  private readonly runtime: IIdentityRuntime;

  private readonly origin: string;

  private readonly now: () => number;

  private readonly slotId: string;

  constructor(
    ...args: [
      storage: TAccountAttemptStorageInput,
      runtime: IIdentityRuntime,
      origin: string,
      now?: () => number,
      slotId?: string,
    ]
  ) {
    const [storage, runtime, origin, now = () => Math.floor(Date.now() / 1000), slotId = 'default'] = args;
    if (new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
    this.storage = isSyncSqlStorage(storage) ? new SyncSqlAccountAttemptStorage(storage) : storage;
    this.runtime = runtime;
    this.origin = origin;
    this.now = now;
    this.slotId = slotId;
  }

  private async actor(token: string): Promise<IAccessProof> {
    const proof = await this.runtime.verifier.verify(token);
    if (proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    await this.runtime.identity.read(proof);
    return proof;
  }

  private async loadPendingAttempt(
    actor: IAccessProof,
    stateHash: string,
    code: string | null,
  ): Promise<IVerifiedPendingAttempt> {
    const row = await this.storage.readAttempt(this.slotId, stateHash);
    if (!row || row.person_id !== actor.personId || row.session_id !== actor.sessionId || row.expires_at <= this.now()) {
      throw new IdentityError('INVALID_PASS');
    }
    if (row.status !== 'pending' || !row.verifier) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const verifier = row.verifier;
    if (code !== null) {
      const challenge = await IdentityAuthorizationCodes.challenge(verifier);
      const valid = await this.runtime.codes.programBinding(code, row.client_id, row.redirect_uri, challenge);
      if (!valid) throw new IdentityError('INVALID_PASS');
    }
    if (row.expires_at <= this.now()) throw new IdentityError('INVALID_PASS');
    return { row, verifier };
  }

  private async exchangeVerifiedProgramTokens(
    actor: IAccessProof,
    attempt: IVerifiedPendingAttempt,
    code: string,
  ): Promise<IIdentityTokens> {
    const tokens = await this.runtime.programs.exchange({
      code,
      clientId: attempt.row.client_id,
      redirectUri: attempt.row.redirect_uri,
      verifier: attempt.verifier,
    });
    const proof = await this.runtime.verifier.verify(tokens.accessToken);
    const status = await this.runtime.identity.read(proof);
    const matchesIssued = proof.kind === 'program'
      && proof.personId === actor.personId
      && tokens.sessionId === proof.sessionId
      && tokens.expiresAt === proof.expiresAt
      && status.session.clientId === attempt.row.client_id
      && tokens.sessionExpiresAt === status.session.expiresAt;
    if (!matchesIssued) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return tokens;
  }

  /** Every concurrent tab gets independent state/PKCE without holding a lock across awaits. */
  async prepare(token: string, label: string): Promise<{ authorizationUrl: string }> {
    if (!AccessPassPolicy.text(label, 160)) throw new IdentityError('INVALID_REQUEST');
    await this.storage.ensureSchema();
    const actor = await this.actor(token);
    const active = await this.storage.countPending(this.slotId, this.now());
    if (active >= 16) throw new IdentityError('INVALID_REQUEST');
    const verifier = IdentitySecrets.random();
    const state = IdentitySecrets.random();
    const redirectUri = this.origin + '/account/program/callback';
    const client = await this.runtime.clients.register({ name: label, redirectUris: [redirectUri] });
    const request = await this.runtime.authorization.programRequest({
      clientId: client.id,
      redirectUri,
      challenge: await IdentityAuthorizationCodes.challenge(verifier),
      state,
    });
    await this.storage.insertAttempt(this.slotId, {
      state_hash: await IdentitySecrets.hash(state),
      person_id: actor.personId,
      session_id: actor.sessionId,
      client_id: client.id,
      redirect_uri: redirectUri,
      verifier,
      expires_at: request.expiresAt,
    });
    return { authorizationUrl: this.origin + '/authorize?request=' + encodeURIComponent(request.nonce) };
  }

  async complete(token: string, state: string, code: string | null): Promise<TAccountProgramResult> {
    if (!AuthHttpProtocol.isOpaqueToken(state) || (code !== null && !AuthHttpProtocol.isOpaqueToken(code))) {
      throw new IdentityError('INVALID_PASS');
    }
    await this.storage.ensureSchema();
    const actor = await this.actor(token);
    const stateHash = await IdentitySecrets.hash(state);
    const pending = await this.loadPendingAttempt(actor, stateHash, code);
    // Durable CAS barrier before the one exchange. Unknown response/restart must not retry it.
    const codeHash = code === null ? null : await IdentitySecrets.hash(code);
    const claimed = await this.storage.claimAttempt(this.slotId, stateHash, codeHash);
    if (!claimed) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (code === null) {
      await this.storage.markConsumed(this.slotId, stateHash);
      return { denied: true };
    }
    const tokens = await this.exchangeVerifiedProgramTokens(actor, pending, code);
    // Revoking the global session while exchange/signing was in flight cannot reveal a new secret.
    const still = await this.actor(token);
    if (still.personId !== actor.personId || still.sessionId !== actor.sessionId) {
      throw new IdentityError('INVALID_PASS');
    }
    await this.storage.markConsumed(this.slotId, stateHash);
    // Tokens are not persisted here. Even a lost final HTTP reply does not reveal them again.
    return { denied: false, clientId: pending.row.client_id, issuer: this.origin, tokens };
  }
}
