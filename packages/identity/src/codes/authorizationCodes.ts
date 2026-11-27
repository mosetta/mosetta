import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy, STATIC_PROGRAM_MAX_TTL_SECONDS, identityNow } from '../access/policy';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { GrantCeilings } from '../grants/ceilings';
import { IdentityRedirects } from '../oauth/redirectUris';
import type { TIdentityClock } from '../access/model';
import type { IIdentityCode, IIdentityCodeInput, IIdentityCodes, TIdentityCodeMode } from './model';

/** Durable one-use authorization codes, independent of an isolate's memory or signing keys. */
export class IdentityAuthorizationCodes {
  constructor(
    private readonly store: IIdentityCodes,
    private readonly now: TIdentityClock = identityNow,
    private readonly ttlSeconds = 60,
  ) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 600) throw new IdentityError('INVALID_CONFIG');
  }

  static async challenge(verifier: string): Promise<string> {
    if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new IdentityError('INVALID_PASS');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /** Does not authorize consent itself. Only the trusted authorization flow calls issue. */
  async issue(input: IIdentityCodeInput): Promise<{ code: string; expiresAt: number }> {
    const now = this.now();
    const ceiling = input?.ceiling === null ? null : GrantCeilings.parse(input?.ceiling);
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || input.mode !== 'browser' && input.mode !== 'program'
      || !AccessPassPolicy.text(input.clientId, 512) || !IdentityRedirects.valid(input.redirectUri)
      || typeof input.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.challenge)
      || !AccessPassPolicy.text(input.personId) || !AccessPassPolicy.text(input.sessionId) || !AccessPassPolicy.text(input.label, 200)
      || (input.staticPass !== undefined && (input.staticPass !== true || input.mode !== 'program'))
      || (input.programTtlSeconds !== undefined && (input.mode !== 'program' || !Number.isSafeInteger(input.programTtlSeconds)
        || input.programTtlSeconds < 1 || input.programTtlSeconds > STATIC_PROGRAM_MAX_TTL_SECONDS))
      || (input.mode === 'browser' ? input.ceiling !== null : ceiling === null)) throw new IdentityError('INVALID_ISSUANCE');
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + this.ttlSeconds)) throw new IdentityError('INVALID_CONFIG');
    const code = IdentitySecrets.random();
    const expiresAt = now + this.ttlSeconds;
    await this.store.create({ mode: input.mode, clientId: input.clientId, redirectUri: input.redirectUri, challenge: input.challenge,
      personId: input.personId, sessionId: input.sessionId, label: input.label, ceiling,
      ...(input.staticPass ? { staticPass: true } : {}),
      ...(input.programTtlSeconds !== undefined ? { programTtlSeconds: input.programTtlSeconds } : {}),
      hash: await IdentitySecrets.hash(code), createdAt: now, expiresAt });
    return { code, expiresAt };
  }

  /** Server-only check; no code is consumed or exchanged by a browser completion callback. */
  async programBinding(code: string, clientId: string, redirectUri: string, challenge: string): Promise<boolean> {
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code) || !AccessPassPolicy.text(clientId, 512)
      || !IdentityRedirects.valid(redirectUri) || typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return false;
    const record = await this.store.inspect(await IdentitySecrets.hash(code), { mode: 'program', clientId, redirectUri, challenge }, this.now());
    return !!record && record.mode === 'program' && record.clientId === clientId && record.redirectUri === redirectUri
      && record.challenge === challenge && record.expiresAt > this.now() && GrantCeilings.parse(record.ceiling) !== null;
  }

  /** mode is selected by the trusted endpoint, never by a public token request's body. */
  async consume(code: string, clientId: string, redirectUri: string, verifier: string, mode: TIdentityCodeMode): Promise<IIdentityCode> {
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)
      || !AccessPassPolicy.text(clientId, 512) || !IdentityRedirects.valid(redirectUri)
      || mode !== 'browser' && mode !== 'program') throw new IdentityError('INVALID_PASS');
    const binding = { mode, clientId, redirectUri, challenge: await IdentityAuthorizationCodes.challenge(verifier) };
    const hash = await IdentitySecrets.hash(code);
    const record = await this.store.consume(hash, binding, this.now());
    if (!record || record.hash !== hash || record.mode !== mode || record.clientId !== clientId || record.redirectUri !== redirectUri
      || record.challenge !== binding.challenge || !AccessPassPolicy.text(record.personId) || !AccessPassPolicy.text(record.sessionId)
      || !AccessPassPolicy.text(record.label, 200) || !Number.isSafeInteger(record.createdAt) || record.createdAt > this.now()
      || !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.createdAt || record.expiresAt > record.createdAt + 600
      || record.expiresAt <= this.now()
      || (record.staticPass !== undefined && (record.staticPass !== true || mode !== 'program'))
      || (record.programTtlSeconds !== undefined && (mode !== 'program' || !Number.isSafeInteger(record.programTtlSeconds)
        || record.programTtlSeconds < 1 || record.programTtlSeconds > STATIC_PROGRAM_MAX_TTL_SECONDS))
      || (mode === 'browser' ? record.ceiling !== null : GrantCeilings.parse(record.ceiling) === null)) throw new IdentityError('INVALID_PASS');
    return record;
  }
}
