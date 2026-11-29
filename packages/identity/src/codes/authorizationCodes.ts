import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy, STATIC_PROGRAM_MAX_TTL_SECONDS } from '../access/policy';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { GrantCeilings } from '../grants/ceilings';
import { IdentityRedirects } from '../oauth/redirectUris';
import { IdentityValidation } from '../validation';
import type { TIdentityClock } from '../access/model';
import type { IProjectAllowance } from '../authorization/policy';
import type { IIdentityCode, IIdentityCodeBinding, IIdentityCodeInput, IIdentityCodes, TIdentityCodeMode } from './model';

/** Durable one-use authorization codes, independent of an isolate's memory or signing keys. */
export class IdentityAuthorizationCodes {
  constructor(
    private readonly store: IIdentityCodes,
    private readonly now: TIdentityClock = AccessPassPolicy.now,
    private readonly ttlSeconds = 60,
  ) {
    if (!IdentityValidation.isSafeIntInRange(ttlSeconds, 1, 600)) throw new IdentityError('INVALID_CONFIG');
  }

  static async challenge(verifier: string): Promise<string> {
    if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new IdentityError('INVALID_PASS');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return IdentitySecrets.encodeBase64Url(new Uint8Array(digest));
  }

  private static validProgramOptions(mode: TIdentityCodeMode, staticPass: unknown, programTtlSeconds: unknown): boolean {
    if (staticPass !== undefined && (staticPass !== true || mode !== 'program')) return false;
    if (programTtlSeconds === undefined) return true;
    return mode === 'program' && IdentityValidation.isSafeIntInRange(programTtlSeconds, 1, STATIC_PROGRAM_MAX_TTL_SECONDS);
  }

  private static validateIssueInput(input: IIdentityCodeInput): IProjectAllowance[] | null {
    if (!IdentityValidation.isPlainObject(input)) throw new IdentityError('INVALID_ISSUANCE');
    const ceiling = input.ceiling === null ? null : GrantCeilings.parse(input.ceiling);
    const validMode = input.mode === 'browser' || input.mode === 'program';
    const validCeiling = input.mode === 'browser' ? input.ceiling === null : ceiling !== null;
    if (!validMode || !AccessPassPolicy.text(input.clientId, 512) || !IdentityRedirects.valid(input.redirectUri)
      || !IdentitySecrets.isToken(input.challenge) || !AccessPassPolicy.text(input.personId)
      || !AccessPassPolicy.text(input.sessionId) || !AccessPassPolicy.text(input.label, 200)
      || !IdentityAuthorizationCodes.validProgramOptions(input.mode, input.staticPass, input.programTtlSeconds)
      || !validCeiling) {
      throw new IdentityError('INVALID_ISSUANCE');
    }
    return ceiling;
  }

  private static matchesRecordTiming(record: IIdentityCode, now: number): boolean {
    return Number.isSafeInteger(record.createdAt) && record.createdAt <= now
      && Number.isSafeInteger(record.expiresAt) && record.expiresAt > record.createdAt
      && record.expiresAt <= record.createdAt + 600 && record.expiresAt > now;
  }

  private static isMatchingRecord(
    record: IIdentityCode | null,
    expected: { readonly hash: string; readonly binding: IIdentityCodeBinding; readonly now: number },
  ): record is IIdentityCode {
    if (!record || record.hash !== expected.hash || record.mode !== expected.binding.mode
      || record.clientId !== expected.binding.clientId || record.redirectUri !== expected.binding.redirectUri
      || record.challenge !== expected.binding.challenge) return false;
    if (!AccessPassPolicy.text(record.personId) || !AccessPassPolicy.text(record.sessionId)
      || !AccessPassPolicy.text(record.label, 200) || !IdentityAuthorizationCodes.matchesRecordTiming(record, expected.now)) return false;
    if (!IdentityAuthorizationCodes.validProgramOptions(expected.binding.mode, record.staticPass, record.programTtlSeconds)) return false;
    return expected.binding.mode === 'browser' ? record.ceiling === null : GrantCeilings.parse(record.ceiling) !== null;
  }

  /** Does not authorize consent itself. Only the trusted authorization flow calls issue. */
  async issue(input: IIdentityCodeInput): Promise<{ code: string; expiresAt: number }> {
    const now = this.now();
    const ceiling = IdentityAuthorizationCodes.validateIssueInput(input);
    if (!IdentityValidation.isSafeIntInRange(now, 0) || !Number.isSafeInteger(now + this.ttlSeconds)) throw new IdentityError('INVALID_CONFIG');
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
  async programBinding(
    ...args: [code: string, clientId: string, redirectUri: string, challenge: string]
  ): Promise<boolean> {
    const [code, clientId, redirectUri, challenge] = args;
    if (!IdentitySecrets.isToken(code) || !AccessPassPolicy.text(clientId, 512)
      || !IdentityRedirects.valid(redirectUri) || !IdentitySecrets.isToken(challenge)) return false;
    const record = await this.store.inspect(await IdentitySecrets.hash(code), { mode: 'program', clientId, redirectUri, challenge }, this.now());
    return !!record && record.mode === 'program' && record.clientId === clientId && record.redirectUri === redirectUri
      && record.challenge === challenge && record.expiresAt > this.now() && GrantCeilings.parse(record.ceiling) !== null;
  }

  /** mode is selected by the trusted endpoint, never by a public token request's body. */
  async consume(
    ...args: [code: string, clientId: string, redirectUri: string, verifier: string, mode: TIdentityCodeMode]
  ): Promise<IIdentityCode> {
    const [code, clientId, redirectUri, verifier, mode] = args;
    if (!IdentitySecrets.isToken(code) || !AccessPassPolicy.text(clientId, 512) || !IdentityRedirects.valid(redirectUri)
      || (mode !== 'browser' && mode !== 'program')) throw new IdentityError('INVALID_PASS');
    const binding: IIdentityCodeBinding = { mode, clientId, redirectUri, challenge: await IdentityAuthorizationCodes.challenge(verifier) };
    const hash = await IdentitySecrets.hash(code);
    const record = await this.store.consume(hash, binding, this.now());
    if (!IdentityAuthorizationCodes.isMatchingRecord(record, { hash, binding, now: this.now() })) throw new IdentityError('INVALID_PASS');
    return record;
  }
}
