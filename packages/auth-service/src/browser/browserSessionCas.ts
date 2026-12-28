import { IdentityError, IdentityRedirects } from '@mosetta/identity';
import type { IAccessProof, IIdentityTokens } from '@mosetta/identity';
import { AuthHttpProtocol } from '../http/httpProtocol';
import type { IIdentityRuntime } from '../http/runtime';
import type { IBrowserLoginInput } from '../transport/transport';
import type { IBrowserSessionRow } from './browserSessionTypes';

const ALLOWED_LOGIN_INPUT_KEYS = new Set(['origin', 'projectId', 'returnTo']);
const MAX_POLL_INTERVAL_MS = 100;

export interface IBrowserSessionCasHelpers {
  readonly nowMs: () => number;
  readonly waitTimeoutMs: number;
  readonly pollIntervalMs: number;
}

/** Pure helpers for browser session login validation, token verification, row construction, and lease polling. */
export class BrowserSessionCas {
  static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
  }

  static nextPollDelay(current: number): number {
    return Math.min(current * 2, MAX_POLL_INTERVAL_MS);
  }

  static safeReturnPath(origin: string, candidate: string | null): string | null {
    if (!candidate || candidate.length > 4096 || /[\\\r\n]/.test(candidate)) return null;
    try {
      const back = new URL(candidate, origin);
      if (
        back.origin !== origin
        || !back.pathname.startsWith('/')
        || back.pathname.startsWith('//')
        || back.pathname.startsWith('/__mosetta__/identity/')
      ) {
        return null;
      }
      const relative = back.pathname + back.search + back.hash;
      const reparsed = new URL(relative, origin);
      if (reparsed.origin !== origin || reparsed.pathname.startsWith('//')) return null;
      return relative;
    } catch {
      // safe: malformed return URL is rejected by the caller or falls back to default landing
      return null;
    }
  }

  static validateLoginReturnPath(input: IBrowserLoginInput): string {
    if (
      !input
      || typeof input !== 'object'
      || Array.isArray(input)
      || Object.keys(input).some((key) => !ALLOWED_LOGIN_INPUT_KEYS.has(key))
      || !IdentityRedirects.valid(input.origin)
      || new URL(input.origin).origin !== input.origin
      || typeof input.returnTo !== 'string'
    ) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const safePath = BrowserSessionCas.safeReturnPath(input.origin, input.returnTo);
    if (!safePath) throw new IdentityError('INVALID_REQUEST');
    return safePath;
  }

  static async verifySessionTokens(
    tokens: IIdentityTokens,
    runtime: IIdentityRuntime,
    previous?: IBrowserSessionRow,
  ): Promise<IAccessProof> {
    const proof = await runtime.verifier.verify(tokens?.accessToken);
    const current = await runtime.identity.read(proof);
    const matchesPrevious = !previous || (
      proof.personId === previous.person_id
      && proof.sessionId === previous.session_id
      && tokens.sessionExpiresAt === previous.session_expires
    );
    if (
      proof.kind !== 'session'
      || tokens.sessionId !== proof.sessionId
      || tokens.expiresAt !== proof.expiresAt
      || tokens.sessionExpiresAt !== current.session.expiresAt
      || !AuthHttpProtocol.isOpaqueToken(tokens.refreshToken)
      || !matchesPrevious
    ) {
      throw new IdentityError('INVALID_PASS');
    }
    return proof;
  }

  static sessionRowFor(tokens: IIdentityTokens, personId: string, revision: number): IBrowserSessionRow {
    return {
      access: tokens.accessToken,
      refresh: tokens.refreshToken,
      person_id: personId,
      session_id: tokens.sessionId,
      access_expires: tokens.expiresAt,
      session_expires: tokens.sessionExpiresAt,
      status: 'ready',
      revision,
      claim_token: null,
      claim_expires_at: null,
    };
  }
}
