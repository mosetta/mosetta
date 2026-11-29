import { decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';
import type { JWTPayload } from 'jose';
import { IdentityError } from '../errors/identityError';
import { AccessKeyRepository } from '../keys/accessKeys';
import { IdentityValidation } from '../validation';
import { ACCESS_PASS_TYPE, AccessPassPolicy, STATIC_PROGRAM_MAX_TTL_SECONDS } from './policy';
import type { IAccessIssue, IAccessProof, IAccessVerificationKeys, TIdentityClock } from './model';

const ALLOWED_JWT_CLAIMS = ['iss', 'aud', 'sub', 'sid', 'jti', 'iat', 'exp', 'v', 'kind', 'gid', 'parent', 'via', 'st'] as const;

/** Issues only identity/session references; authorization must validate their current state. */
export class AccessPassIssuer {
  private readonly policy: AccessPassPolicy;

  private readonly keys: AccessKeyRepository;

  private readonly now: TIdentityClock;

  private readonly newId: () => string;

  constructor(
    ...args: [
      policy: AccessPassPolicy,
      keys: AccessKeyRepository,
      now?: TIdentityClock,
      newId?: () => string,
    ]
  ) {
    const [policy, keys, now = AccessPassPolicy.now, newId = (): string => crypto.randomUUID()] = args;
    this.policy = policy;
    this.keys = keys;
    this.now = now;
    this.newId = newId;
  }

  async issue(input: IAccessIssue): Promise<string> {
    const now = this.now();
    const expiresAt = this.policy.deadline(input, now);
    const signing = await this.keys.signingKey();
    const tokenId = this.newId();
    if (!AccessPassPolicy.text(tokenId)) throw new IdentityError('INVALID_CONFIG');
    return new SignJWT({ v: 1, kind: input.kind, sid: input.sessionId,
      ...(input.grantId ? { gid: input.grantId } : {}),
      ...(input.parent ? { parent: input.parent.tokenId } : {}),
      ...(input.staticPass ? { st: 1 } : {}),
      via: [...input.parent?.via ?? [], ...input.via ?? []],
    }).setProtectedHeader({ alg: 'ES256', typ: ACCESS_PASS_TYPE, kid: signing.kid })
      .setIssuer(this.policy.issuer).setAudience(input.recipientAudience ?? this.policy.audience).setSubject(input.personId)
      .setJti(tokenId).setIssuedAt(now).setExpirationTime(expiresAt).sign(signing.key);
  }
}

/** Local cryptographic verification is separate from session revocation and current capabilities. */
export class AccessPassVerifier {
  constructor(
    private readonly policy: AccessPassPolicy,
    private readonly keys: IAccessVerificationKeys,
    private readonly now: TIdentityClock = AccessPassPolicy.now,
  ) {}

  private validateCoreClaims(payload: JWTPayload): void {
    if (!IdentityValidation.hasOnlyKeys(payload, ALLOWED_JWT_CLAIMS) || payload.v !== 1
      || payload.iss !== this.policy.issuer || payload.aud !== this.policy.audience
      || !AccessPassPolicy.text(payload.sub) || !AccessPassPolicy.text(payload.sid) || !AccessPassPolicy.text(payload.jti)
      || !AccessPassPolicy.kind(payload.kind) || !AccessPassPolicy.chain(payload.via)) {
      throw new IdentityError('INVALID_PASS');
    }
  }

  private validateTimingAndBindings(payload: JWTPayload, now: number): boolean {
    const isStatic = payload.st === 1;
    const maxTtl = isStatic ? STATIC_PROGRAM_MAX_TTL_SECONDS : this.policy.ttlSeconds;
    const validStatic = payload.st === undefined || (isStatic && payload.kind === 'program');
    const validGrant = payload.kind === 'session' ? payload.gid === undefined : AccessPassPolicy.text(payload.gid);
    const validParent = payload.kind === 'delegated' ? AccessPassPolicy.text(payload.parent) : payload.parent === undefined;
    if (!validStatic || !validGrant || !validParent
      || !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)
      || payload.iat! < 0 || payload.iat! > now + this.policy.clockSkewSeconds
      || payload.exp! <= payload.iat! || payload.exp! - payload.iat! > maxTtl) {
      throw new IdentityError('INVALID_PASS');
    }
    return isStatic;
  }

  private proof(payload: JWTPayload, now: number): IAccessProof {
    this.validateCoreClaims(payload);
    const isStatic = this.validateTimingAndBindings(payload, now);
    return {
      issuer: this.policy.issuer, audience: this.policy.audience, personId: payload.sub!, sessionId: payload.sid as string,
      tokenId: payload.jti!, kind: payload.kind as IAccessProof['kind'], ...(payload.gid ? { grantId: payload.gid as string } : {}),
      ...(payload.parent ? { parentTokenId: payload.parent as string } : {}), via: [...payload.via as readonly string[]],
      issuedAt: payload.iat!, expiresAt: payload.exp!,
      ...(isStatic ? { staticPass: true } : {}),
    };
  }

  async verify(token: string): Promise<IAccessProof> {
    if (typeof token !== 'string' || token.length > 16_384) throw new IdentityError('INVALID_PASS');
    try {
      const header = decodeProtectedHeader(token);
      if (header.alg !== 'ES256' || header.typ !== ACCESS_PASS_TYPE || !AccessPassPolicy.text(header.kid, 128)
        || !IdentityValidation.hasOnlyKeys(header, ['alg', 'typ', 'kid'])) throw new IdentityError('INVALID_PASS');
      const now = this.now();
      const { payload } = await jwtVerify(token, await this.keys.resolve(header.kid), {
        issuer: this.policy.issuer, audience: this.policy.audience, algorithms: ['ES256'], typ: ACCESS_PASS_TYPE,
        currentDate: new Date(now * 1000), clockTolerance: this.policy.clockSkewSeconds,
        requiredClaims: ['iss', 'aud', 'sub', 'sid', 'jti', 'iat', 'exp', 'v', 'kind', 'via'],
      });
      return this.proof(payload, now);
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      // Untrusted JWT parser and signature errors are uniformly invalid, with no token text.
      throw new IdentityError('INVALID_PASS');
    }
  }
}
