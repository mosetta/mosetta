import { ProgramFamilyApproval } from './programApproval';
import type { IIdentityCode } from '../codes/model';
import { IdentityError } from '../errors/identityError';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { GrantCeilings } from '../grants/ceilings';
import type { IIdentityGrant } from '../grants/model';
import { AccessPassIssuer } from '../access/accessPass';
import { AccessPassPolicy, STATIC_PROGRAM_MAX_TTL_SECONDS } from '../access/policy';
import { AccessKeyRepository } from '../keys/accessKeys';
import { IdentityValidation } from '../validation';
import type { TIdentityClock } from '../access/model';
import type { IProjectAllowance } from '../authorization/policy';
import type { IIdentitySession, IIdentitySessions, IIdentityTokens, IOpenSession } from './model';

const OPEN_KEYS = ['personId', 'kind', 'grant', 'label', 'clientId', 'ttlSeconds', 'staticPass'] as const;

/** Refresh rotation never changes the absolute session deadline or its consent reference. */
export class IdentitySessionManager {
  private readonly policy: AccessPassPolicy;

  private readonly keys: AccessKeyRepository;

  private readonly sessions: IIdentitySessions;

  private readonly now: TIdentityClock;

  private readonly ttlSeconds: number;

  private readonly newId: () => string;

  private readonly newSecret: () => string;

  constructor(
    ...args: [
      policy: AccessPassPolicy,
      keys: AccessKeyRepository,
      sessions: IIdentitySessions,
      now?: TIdentityClock,
      ttlSeconds?: number,
      newId?: () => string,
      newSecret?: () => string,
    ]
  ) {
    const [policy, keys, sessions, now = AccessPassPolicy.now, ttlSeconds = 30 * 86400, newId = (): string => crypto.randomUUID(), newSecret = IdentitySecrets.random] = args;
    this.policy = policy;
    this.keys = keys;
    this.sessions = sessions;
    this.now = now;
    this.ttlSeconds = ttlSeconds;
    this.newId = newId;
    this.newSecret = newSecret;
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
    if (!IdentitySecrets.isToken(secret)) throw new IdentityError('INVALID_CONFIG');
    return secret;
  }

  private static validateGrantInput(input: IOpenSession): IProjectAllowance[] | null {
    if (input.kind === 'session') {
      if (input.grant !== undefined) throw new IdentityError('INVALID_ISSUANCE');
      return null;
    }
    if (!IdentityValidation.isPlainObject(input.grant) || !IdentityValidation.hasOnlyKeys(input.grant, ['id', 'ceiling'])
      || !AccessPassPolicy.text(input.grant.id)) throw new IdentityError('INVALID_ISSUANCE');
    const ceiling = GrantCeilings.parse(input.grant.ceiling);
    if (!ceiling) throw new IdentityError('INVALID_ISSUANCE');
    return ceiling;
  }

  private static isValidTtlOption(input: IOpenSession): boolean {
    if (input.ttlSeconds === undefined) return true;
    if (input.kind === 'program' && !input.staticPass) return false;
    const maxCustomTtl = input.kind === 'program' ? STATIC_PROGRAM_MAX_TTL_SECONDS : 365 * 86400;
    return IdentityValidation.isSafeIntInRange(input.ttlSeconds, 1, maxCustomTtl);
  }

  private static validateOpenInput(input: IOpenSession): IProjectAllowance[] | null {
    if (!IdentityValidation.isPlainObject(input) || !IdentityValidation.hasOnlyKeys(input, OPEN_KEYS)) throw new IdentityError('INVALID_ISSUANCE');
    const validClient = input.clientId === undefined || (input.kind === 'program' && AccessPassPolicy.text(input.clientId, 512));
    const validStatic = input.staticPass === undefined || (input.staticPass === true && input.kind === 'program');
    if (!AccessPassPolicy.text(input.personId) || !AccessPassPolicy.text(input.label, 200)
      || (input.kind !== 'session' && input.kind !== 'program') || !validClient || !validStatic
      || !IdentitySessionManager.isValidTtlOption(input)) {
      throw new IdentityError('INVALID_ISSUANCE');
    }
    return IdentitySessionManager.validateGrantInput(input);
  }

  open(input: IOpenSession): Promise<IIdentityTokens> {
    return this.openWith(input);
  }

  /** Only the consumed-code exchange calls this; no ordinary-open fallback is permitted. */
  openProgram(approval: IIdentityCode): Promise<IIdentityTokens> {
    const code: IIdentityCode = { ...approval, ceiling: GrantCeilings.parse(approval?.ceiling) };
    if (code.mode !== 'program' || !IdentitySecrets.isHash(code.hash) || !code.ceiling?.length) return Promise.reject(new IdentityError('INVALID_PASS'));
    return this.openWith({ personId: code.personId, kind: 'program', label: code.label, clientId: code.clientId,
      grant: { id: 'approval_' + code.hash, ceiling: code.ceiling },
      ...(code.staticPass ? { staticPass: true } : {}),
      ...(code.programTtlSeconds !== undefined ? { ttlSeconds: code.programTtlSeconds } : {}) }, code);
  }

  private async openWith(input: IOpenSession, approval?: IIdentityCode): Promise<IIdentityTokens> {
    if (approval && typeof this.sessions.createProgram !== 'function') throw new IdentityError('INVALID_CONFIG');
    const ceiling = IdentitySessionManager.validateOpenInput(input);
    const now = this.now();
    const id = this.newId();
    const ttl = input.ttlSeconds ?? this.ttlSeconds;
    if (!AccessPassPolicy.text(id) || !IdentityValidation.isSafeIntInRange(now, 0) || !Number.isSafeInteger(now + ttl)) throw new IdentityError('INVALID_CONFIG');
    const session: IIdentitySession = { id, personId: input.personId, kind: input.kind, label: input.label,
      createdAt: now, expiresAt: now + ttl, revokedAt: null, ...(input.grant ? { grantId: input.grant.id } : {}),
      ...(input.clientId === undefined ? {} : { clientId: input.clientId }) };
    const grant: IIdentityGrant | null = input.grant && ceiling ? { id: input.grant.id, personId: session.personId, sessionId: session.id,
      kind: 'program', audience: this.policy.audience, ceiling, issuedAt: now, expiresAt: session.expiresAt, revokedAt: null } : null;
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
    if (!IdentitySecrets.isToken(token)) throw new IdentityError('INVALID_PASS');
    const replacement = this.secret();
    if (replacement === token) throw new IdentityError('INVALID_CONFIG');
    const now = this.now();
    const session = await this.sessions.rotate(await IdentitySecrets.hash(token), await IdentitySecrets.hash(replacement), now);
    if (!session || session.revokedAt !== null || session.expiresAt <= now) throw new IdentityError('INVALID_PASS');
    return this.tokens(session, replacement);
  }
}
