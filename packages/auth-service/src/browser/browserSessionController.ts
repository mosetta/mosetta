import { IdentityAuthorizationCodes, IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityTokens } from '@mosetta/identity';
import { AuthHttpProtocol } from '../http/httpProtocol';
import type { IIdentityRuntime } from '../http/runtime';
import { IdentityReplies } from '../transport/transport';
import type { IBrowserLoginComplete, IBrowserLoginInput, IBrowserLoginPrepared, TIdentityReply } from '../transport/transport';
import { IdentityAccountProgramAttempts } from './accountProgram';
import type { TAccountProgramResult } from './accountProgram';
import { BrowserSessionCas } from './browserSessionCas';
import type {
  IBrowserLoginRow,
  IBrowserSessionBinding,
  IBrowserSessionControllerOptions,
  IBrowserSessionRevokeResult,
  IBrowserSessionRow,
  IBrowserSessionSlotStorage,
} from './browserSessionTypes';

const DEFAULT_LEASE_MS = 15_000;
const DEFAULT_WAIT_TIMEOUT_MS = 3_000;
const DEFAULT_POLL_INTERVAL_MS = 15;

/** Portable stateless CAS browser-session controller shared across Cloudflare, VPS, Lambda, and tests. */
export class BrowserSessionController implements IBrowserSessionBinding {
  private readonly slot: IBrowserSessionSlotStorage;

  private readonly runtimeOf: () => IIdentityRuntime;

  private readonly issuerOriginOf: () => string;

  private readonly nowMs: () => number;

  private readonly leaseMs: number;

  private readonly waitTimeoutMs: number;

  private readonly pollIntervalMs: number;

  constructor(
    ...args: [
      slot: IBrowserSessionSlotStorage,
      runtimeOf: () => IIdentityRuntime,
      issuerOriginOf: () => string,
      options?: IBrowserSessionControllerOptions,
    ]
  ) {
    const [slot, runtimeOf, issuerOriginOf, options = {}] = args;
    this.slot = slot;
    this.runtimeOf = runtimeOf;
    this.issuerOriginOf = issuerOriginOf;
    this.nowMs = options.nowMs ?? Date.now;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  private nowSeconds(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  private async replayCompletedLogin(row: IBrowserLoginRow, codeHash: string): Promise<IBrowserLoginComplete> {
    const session = await this.slot.readSession();
    if (row.code_hash !== codeHash || !session) throw new IdentityError('INVALID_PASS');
    const runtime = this.runtimeOf();
    await runtime.identity.read(await runtime.verifier.verify(session.access));
    return { returnTo: row.return_to, sessionExpiresAt: session.session_expires };
  }

  private async waitForLoginCompletion(
    initial: IBrowserLoginRow,
    stateHash: string,
    codeHash: string,
  ): Promise<IBrowserLoginComplete> {
    const deadline = this.nowMs() + this.waitTimeoutMs;
    let pollDelay = this.pollIntervalMs;
    let row: IBrowserLoginRow | null = initial;
    while (true) {
      if (!row || row.expires_at <= this.nowSeconds() || row.state_hash !== stateHash) {
        throw new IdentityError('INVALID_PASS');
      }
      if (row.status === 'complete') return this.replayCompletedLogin(row, codeHash);
      const nowMs = this.nowMs();
      if (row.status !== 'uncertain' || row.claim_expires_at === null) {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      if (row.claim_expires_at <= nowMs) {
        if (row.claim_token !== null) await this.slot.expireLoginClaim(row.claim_token, nowMs);
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      const remaining = Math.min(deadline, row.claim_expires_at) - nowMs;
      if (remaining <= 0) throw new IdentityError('IDENTITY_UNAVAILABLE');
      await BrowserSessionCas.sleep(Math.min(pollDelay, remaining));
      pollDelay = BrowserSessionCas.nextPollDelay(pollDelay);
      row = await this.slot.readLogin();
    }
  }

  private async claimAndExchangeLogin(
    stateHash: string,
    codeHash: string,
    code: string,
  ): Promise<IBrowserLoginComplete> {
    const claimToken = IdentitySecrets.random();
    const claimed = await this.slot.claimLogin(stateHash, codeHash, claimToken, this.nowMs() + this.leaseMs);
    if (claimed && claimed.verifier) {
      const runtime = this.runtimeOf();
      try {
        const tokens = await runtime.exchange.browser({
          code,
          clientId: 'browser:' + claimed.origin,
          redirectUri: claimed.origin + '/__mosetta__/identity/callback',
          verifier: claimed.verifier,
        });
        const proof = await BrowserSessionCas.verifySessionTokens(tokens, runtime);
        const committed = await this.slot.completeLoginAndWriteSession(
          claimToken,
          BrowserSessionCas.sessionRowFor(tokens, proof.personId, 1),
        );
        if (!committed) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return { returnTo: claimed.return_to, sessionExpiresAt: tokens.sessionExpiresAt };
      } catch (error) {
        await this.slot.settleLoginUncertain(claimToken).catch(() => undefined);
        throw error;
      }
    }
    const latest = await this.slot.readLogin();
    if (!latest) throw new IdentityError('INVALID_PASS');
    return this.waitForLoginCompletion(latest, stateHash, codeHash);
  }

  private async runRefreshClaim(claimed: IBrowserSessionRow, claimToken: string): Promise<string> {
    const runtime = this.runtimeOf();
    try {
      const next = await runtime.service.refresh(claimed.refresh);
      const proof = await BrowserSessionCas.verifySessionTokens(next, runtime, claimed);
      const committed = await this.slot.commitSessionRefresh(
        claimToken,
        BrowserSessionCas.sessionRowFor(next, proof.personId, claimed.revision + 1),
      );
      if (!committed) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return next.accessToken;
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'INVALID_PASS') {
        await this.slot.deleteSessionIfClaimed(claimToken).catch(() => undefined);
      } else {
        // Persist settled uncertainty: a lost response or restart must never retry the old refresh.
        await this.slot.settleSessionUncertain(claimToken).catch(() => undefined);
      }
      throw error;
    }
  }

  private async openProgramAttempts(actorAccess: string): Promise<IdentityAccountProgramAttempts> {
    if (!this.slot.programStorage) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const row = await this.slot.readSession();
    if (!row || row.status !== 'ready') throw new IdentityError('INVALID_PASS');
    const runtime = this.runtimeOf();
    const proof = await runtime.verifier.verify(actorAccess);
    if (proof.kind !== 'session' || proof.personId !== row.person_id || proof.sessionId !== row.session_id) {
      throw new IdentityError('INVALID_PASS');
    }
    return new IdentityAccountProgramAttempts(
      this.slot.programStorage,
      runtime,
      this.issuerOriginOf(),
      () => this.nowSeconds(),
      this.slot.slotId,
    );
  }

  prepare(input: IBrowserLoginInput): Promise<TIdentityReply<IBrowserLoginPrepared>> {
    return IdentityReplies.capture(async () => {
      const returnTo = BrowserSessionCas.validateLoginReturnPath(input);
      const [existingSession, existingLogin] = await Promise.all([this.slot.readSession(), this.slot.readLogin()]);
      if (existingSession || existingLogin) throw new IdentityError('INVALID_REQUEST');
      const verifier = IdentitySecrets.random();
      const state = IdentitySecrets.random();
      const prepared = await this.runtimeOf().authorization.browserRequest({
        origin: input.origin,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        challenge: await IdentityAuthorizationCodes.challenge(verifier),
        state,
      });
      const inserted = await this.slot.createLoginIfEmpty({
        origin: input.origin,
        verifier,
        state_hash: await IdentitySecrets.hash(state),
        return_to: returnTo,
        expires_at: prepared.expiresAt,
        status: 'pending',
        code_hash: null,
        claim_token: null,
        claim_expires_at: null,
      });
      if (!inserted) throw new IdentityError('INVALID_REQUEST');
      return { ...prepared, state };
    });
  }

  complete(state: string, code: string): Promise<TIdentityReply<IBrowserLoginComplete>> {
    return IdentityReplies.capture(async () => {
      if (!AuthHttpProtocol.isOpaqueToken(state) || !AuthHttpProtocol.isOpaqueToken(code)) {
        throw new IdentityError('INVALID_PASS');
      }
      const [stateHash, codeHash, initial] = await Promise.all([
        IdentitySecrets.hash(state),
        IdentitySecrets.hash(code),
        this.slot.readLogin(),
      ]);
      if (!initial || initial.expires_at <= this.nowSeconds() || initial.state_hash !== stateHash) {
        throw new IdentityError('INVALID_PASS');
      }
      if (initial.status === 'complete') return this.replayCompletedLogin(initial, codeHash);
      if (initial.status === 'pending' && initial.verifier) {
        return this.claimAndExchangeLogin(stateHash, codeHash, code);
      }
      return this.waitForLoginCompletion(initial, stateHash, codeHash);
    });
  }

  install(tokens: IIdentityTokens): Promise<TIdentityReply<void>> {
    return IdentityReplies.capture(async () => {
      if (await this.slot.readSession()) throw new IdentityError('INVALID_ISSUANCE');
      const proof = await BrowserSessionCas.verifySessionTokens(tokens, this.runtimeOf());
      const inserted = await this.slot.insertSessionIfEmpty(BrowserSessionCas.sessionRowFor(tokens, proof.personId, 1));
      if (!inserted) throw new IdentityError('INVALID_ISSUANCE');
    });
  }

  access(): Promise<TIdentityReply<string>> {
    return IdentityReplies.capture(async () => {
      const deadline = this.nowMs() + this.waitTimeoutMs;
      let pollDelay = this.pollIntervalMs;
      while (true) {
        const row = await this.slot.readSession();
        const nowMs = this.nowMs();
        const now = Math.floor(nowMs / 1000);
        if (!row || row.session_expires <= now) throw new IdentityError('INVALID_PASS');
        if (row.status === 'ready') {
          if (row.access_expires > now + 15) return row.access;
          const claimToken = IdentitySecrets.random();
          const claimed = await this.slot.claimSessionRefresh(row.revision, claimToken, nowMs + this.leaseMs);
          if (claimed) return this.runRefreshClaim(claimed, claimToken);
          continue;
        }
        if (row.claim_expires_at === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
        if (row.claim_expires_at <= nowMs) {
          if (row.claim_token !== null) await this.slot.expireSessionClaim(row.claim_token, nowMs);
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        const remaining = Math.min(deadline, row.claim_expires_at) - nowMs;
        if (remaining <= 0) throw new IdentityError('IDENTITY_UNAVAILABLE');
        await BrowserSessionCas.sleep(Math.min(pollDelay, remaining));
        pollDelay = BrowserSessionCas.nextPollDelay(pollDelay);
      }
    });
  }

  prepareProgram(label: string, actorAccess: string): Promise<TIdentityReply<{ authorizationUrl: string }>> {
    return IdentityReplies.capture(async () => {
      const attempts = await this.openProgramAttempts(actorAccess);
      return attempts.prepare(actorAccess, label);
    });
  }

  completeProgram(
    state: string,
    code: string | null,
    actorAccess: string,
  ): Promise<TIdentityReply<TAccountProgramResult>> {
    return IdentityReplies.capture(async () => {
      const attempts = await this.openProgramAttempts(actorAccess);
      return attempts.complete(actorAccess, state, code);
    });
  }

  private async revokeRow(): Promise<IBrowserSessionRevokeResult> {
    const row = await this.slot.readSession();
    if (!row) return { revoked: false, personId: null };
    const revoked = await this.runtimeOf().manager.revoke(row.session_id, row.person_id);
    await this.slot.deleteSessionAndLogin();
    return { revoked, personId: row.person_id };
  }

  revokeWithOwner(): Promise<TIdentityReply<IBrowserSessionRevokeResult>> {
    return IdentityReplies.capture(() => this.revokeRow());
  }

  revoke(): Promise<TIdentityReply<boolean>> {
    return IdentityReplies.capture(async () => (await this.revokeRow()).revoked);
  }
}
