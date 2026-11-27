import { ProgramFamilyApproval } from './programApproval';
import type { IIdentityCode } from '../codes/model';
import { IdentityError } from '../errors/identityError';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { GrantCeilings } from '../grants/ceilings';
import type { IIdentityGrant } from '../grants/model';
import { AccessPassIssuer } from '../access/accessPass';
import { AccessPassPolicy, STATIC_PROGRAM_MAX_TTL_SECONDS, identityNow } from '../access/policy';
import { AccessKeyRepository } from '../keys/accessKeys';
import type { TIdentityClock } from '../access/model';
import type { IIdentitySession, IIdentitySessions, IIdentityTokens, IOpenSession } from './model';

/** Refresh rotation never changes the absolute session deadline or its consent reference. */
export class IdentitySessionManager {
  constructor(
    private readonly policy: AccessPassPolicy,
    private readonly keys: AccessKeyRepository,
    private readonly sessions: IIdentitySessions,
    private readonly now: TIdentityClock = identityNow,
    private readonly ttlSeconds = 30 * 86400,
    private readonly newId: () => string = () => crypto.randomUUID(),
    private readonly newSecret: () => string = IdentitySecrets.random,
  ) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) throw new IdentityError('INVALID_CONFIG');
  }

  private async tokens(session: IIdentitySession, refreshToken: string, staticPass = false): Promise<IIdentityTokens> {
    const now = this.now();
    const issuer = new AccessPassIssuer(this.policy, this.keys, () => now, this.newId);
    const accessToken = await issuer.issue({ kind: session.kind, personId: session.personId, sessionId: session.id,
      sessionExpiresAt: session.expiresAt, ...(session.grantId ? { grantId: session.grantId } : {}),
      ...(staticPass ? { staticPass: true } : {}) });
    const maxTtl = staticPass ? STATIC_PROGRAM_MAX_TTL_SECONDS : this.policy.ttlSeconds;
    return { accessToken, refreshToken, expiresAt: Math.min(now + maxTtl, session.expiresAt),
      sessionExpiresAt: session.expiresAt, sessionId: session.id, ...(staticPass ? { staticPass: true } : {}) };
  }

  private secret(): string {
    const secret = this.newSecret();
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new IdentityError('INVALID_CONFIG');
    return secret;
  }

  open(input: IOpenSession): Promise<IIdentityTokens> {
    return this.openWith(input);
  }

  /** Only the consumed-code exchange calls this; no ordinary-open fallback is permitted. */
  openProgram(approval: IIdentityCode): Promise<IIdentityTokens> {
    const code: IIdentityCode = { ...approval, ceiling: GrantCeilings.parse(approval?.ceiling) };
    if (code.mode !== 'program' || !/^[a-f0-9]{64}$/.test(code.hash) || !code.ceiling?.length) return Promise.reject(new IdentityError('INVALID_PASS'));
    return this.openWith({ personId: code.personId, kind: 'program', label: code.label, clientId: code.clientId,
      grant: { id: 'approval_' + code.hash, ceiling: code.ceiling },
      ...(code.staticPass ? { staticPass: true } : {}),
      ...(code.programTtlSeconds !== undefined ? { ttlSeconds: code.programTtlSeconds } : {}) }, code);
  }

  private async openWith(input: IOpenSession, approval?: IIdentityCode): Promise<IIdentityTokens> {
    if (approval && typeof this.sessions.createProgram !== 'function') throw new IdentityError('INVALID_CONFIG');
    const maxCustomTtl = input?.kind === 'program' ? STATIC_PROGRAM_MAX_TTL_SECONDS : 365 * 86400;
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['personId', 'kind', 'grant', 'label', 'clientId', 'ttlSeconds', 'staticPass'].includes(key))
      || !AccessPassPolicy.text(input.personId) || !AccessPassPolicy.text(input.label, 200)
      || input.grant !== undefined && (!input.grant || typeof input.grant !== 'object' || Array.isArray(input.grant)
        || Object.keys(input.grant).some((key) => !['id', 'ceiling'].includes(key)))
      || input.kind !== 'session' && input.kind !== 'program'
      || input.clientId !== undefined && (input.kind !== 'program' || !AccessPassPolicy.text(input.clientId, 512))
      || input.staticPass !== undefined && (input.staticPass !== true || input.kind !== 'program')
      || input.ttlSeconds !== undefined && ((input.kind === 'program' && !input.staticPass) || !Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 1 || input.ttlSeconds > maxCustomTtl)
      || (input.kind === 'session' ? input.grant !== undefined : !AccessPassPolicy.text(input.grant?.id) || !GrantCeilings.parse(input.grant?.ceiling))) throw new IdentityError('INVALID_ISSUANCE');
    const now = this.now();
    const id = this.newId();
    const ttl = input.ttlSeconds ?? this.ttlSeconds;
    if (!AccessPassPolicy.text(id) || !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + ttl)) throw new IdentityError('INVALID_CONFIG');
    const session: IIdentitySession = { id, personId: input.personId, kind: input.kind, label: input.label,
      createdAt: now, expiresAt: now + ttl, revokedAt: null, ...(input.grant ? { grantId: input.grant.id } : {}),
      ...(input.clientId === undefined ? {} : { clientId: input.clientId }) };
    const grant: IIdentityGrant | null = input.grant ? { id: input.grant.id, personId: session.personId, sessionId: session.id,
      kind: 'program', audience: this.policy.audience, ceiling: GrantCeilings.parse(input.grant.ceiling)!,
      issuedAt: now, expiresAt: session.expiresAt, revokedAt: null } : null;
    const refresh = this.secret();
    const tokens = await this.tokens(session, refresh, input.staticPass === true);
    const hash = await IdentitySecrets.hash(refresh);
    if (approval) {
      if (!grant || !ProgramFamilyApproval.matches(session, grant, approval, this.now())) throw new IdentityError('INVALID_PASS');
      await this.sessions.createProgram!(session, hash, grant, approval, this.now());
    } else {
      await this.sessions.create(session, hash, grant);
    }
    return tokens;
  }

  /** Trusted browser code exchange only; programs cannot acquire an interactive family branch. */
  async branch(sessionId: string, personId: string): Promise<IIdentityTokens> {
    if (!AccessPassPolicy.text(sessionId) || !AccessPassPolicy.text(personId)) throw new IdentityError('INVALID_PASS');
    const refresh = this.secret();
    const now = this.now();
    const session = await this.sessions.branch(sessionId, personId, await IdentitySecrets.hash(refresh), now);
    if (!session || session.kind !== 'session' || session.personId !== personId || session.id !== sessionId
      || session.revokedAt !== null || session.expiresAt <= now) throw new IdentityError('INVALID_PASS');
    return this.tokens(session, refresh);
  }

  /** Trusted caller supplies the verified person's family, never a public request's asserted IDs. */
  revoke(sessionId: string, personId: string): Promise<boolean> {
    if (!AccessPassPolicy.text(sessionId) || !AccessPassPolicy.text(personId)) return Promise.reject(new IdentityError('INVALID_PASS'));
    return this.sessions.revoke(sessionId, personId, this.now());
  }

  async refresh(token: string): Promise<IIdentityTokens> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new IdentityError('INVALID_PASS');
    const replacement = this.secret();
    if (replacement === token) throw new IdentityError('INVALID_CONFIG');
    const now = this.now();
    const session = await this.sessions.rotate(await IdentitySecrets.hash(token), await IdentitySecrets.hash(replacement), now);
    if (!session || session.revokedAt !== null || session.expiresAt <= now) throw new IdentityError('INVALID_PASS');
    return this.tokens(session, replacement);
  }
}
