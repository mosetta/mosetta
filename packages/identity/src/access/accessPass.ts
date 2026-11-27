import { decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';
import type { JWTPayload } from 'jose';
import { IdentityError } from '../errors/identityError';
import { AccessKeyRepository } from '../keys/accessKeys';
import { ACCESS_PASS_TYPE, AccessPassPolicy, STATIC_PROGRAM_MAX_TTL_SECONDS, identityNow } from './policy';
import type { IAccessIssue, IAccessProof, IAccessVerificationKeys, TIdentityClock } from './model';

/** Issues only identity/session references; authorization must validate their current state. */
export class AccessPassIssuer {
  constructor(
    private readonly policy: AccessPassPolicy,
    private readonly keys: AccessKeyRepository,
    private readonly now: TIdentityClock = identityNow,
    private readonly newId: () => string = () => crypto.randomUUID(),
  ) {}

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
    private readonly now: TIdentityClock = identityNow,
  ) {}

  private proof(payload: JWTPayload, now: number): IAccessProof {
    const allowed = ['iss', 'aud', 'sub', 'sid', 'jti', 'iat', 'exp', 'v', 'kind', 'gid', 'parent', 'via', 'st'];
    const isStatic = payload.st === 1;
    const maxTtl = isStatic ? STATIC_PROGRAM_MAX_TTL_SECONDS : this.policy.ttlSeconds;
    if (Object.keys(payload).some((key) => !allowed.includes(key)) || payload.v !== 1
      || payload.iss !== this.policy.issuer || payload.aud !== this.policy.audience
      || !AccessPassPolicy.text(payload.sub) || !AccessPassPolicy.text(payload.sid) || !AccessPassPolicy.text(payload.jti)
      || !AccessPassPolicy.kind(payload.kind) || !AccessPassPolicy.chain(payload.via)
      || (payload.st !== undefined && (!isStatic || payload.kind !== 'program'))
      || !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)
      || payload.iat! < 0 || payload.iat! > now + this.policy.clockSkewSeconds
      || payload.exp! <= payload.iat! || payload.exp! - payload.iat! > maxTtl
      || (payload.kind === 'session' ? payload.gid !== undefined : !AccessPassPolicy.text(payload.gid))
      || (payload.kind === 'delegated' ? !AccessPassPolicy.text(payload.parent) : payload.parent !== undefined)) {
      throw new IdentityError('INVALID_PASS');
    }
    return {
      issuer: this.policy.issuer, audience: this.policy.audience, personId: payload.sub, sessionId: payload.sid,
      tokenId: payload.jti, kind: payload.kind, ...(payload.gid ? { grantId: payload.gid as string } : {}),
      ...(payload.parent ? { parentTokenId: payload.parent as string } : {}), via: [...payload.via],
      issuedAt: payload.iat!, expiresAt: payload.exp!,
      ...(isStatic ? { staticPass: true } : {}),
    };
  }

  async verify(token: string): Promise<IAccessProof> {
    if (typeof token !== 'string' || token.length > 16_384) throw new IdentityError('INVALID_PASS');
    try {
      const header = decodeProtectedHeader(token);
      if (header.alg !== 'ES256' || header.typ !== ACCESS_PASS_TYPE || !AccessPassPolicy.text(header.kid, 128)
        || Object.keys(header).some((key) => !['alg', 'typ', 'kid'].includes(key))) throw new IdentityError('INVALID_PASS');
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
