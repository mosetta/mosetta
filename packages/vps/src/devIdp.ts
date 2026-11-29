import {
  DEV_IDP_PERSONAS,
  DEV_IDP_PERSONA_BY_ID,
  computeS256Challenge,
  isValidRedirectUri,
  loadOrGenerateSigningMaterial,
  normalizeIssuer,
  parseBasicClientAuth,
  renderPersonaPickerHtml,
  signJwtRs256,
} from './devIdpCrypto';
import type { IDevIdpPersona, IRsaSigningMaterial } from './devIdpCrypto';
import { randomToken } from './vpsEncoding';

export { DEV_IDP_PERSONAS };
export type { IDevIdpPersona };

export interface IDevIdpConfig {
  /** Public issuer origin, e.g. `https://idp.mosetta.localhost` (no trailing slash). */
  readonly issuer: string;
  /** Expected OAuth client ID. */
  readonly clientId: string;
  /** Expected OAuth client secret. */
  readonly clientSecret: string;
  /** Optional static RS256 private JWK JSON string (`DEV_IDP_PRIVATE_JWK`). */
  readonly privateJwkJson?: string;
  /** Authorization code lifetime in milliseconds (default: 300_000). */
  readonly codeTtlMs?: number;
  /** Clock returning milliseconds since epoch (default: `Date.now`). */
  readonly now?: () => number;
}

export interface IDevIdp {
  readonly issuer: string;
  readonly personas: readonly IDevIdpPersona[];
  fetch(request: Request): Promise<Response>;
}

interface IStoredAuthCode {
  readonly persona: IDevIdpPersona;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly nonce: string | null;
  readonly codeChallenge: string | null;
  readonly expiresAtMs: number;
}

interface IAuthorizeParams {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string | null;
  readonly nonce: string | null;
  readonly codeChallenge: string | null;
}

const DEFAULT_CODE_TTL_MS = 300_000;
const MAX_STORED_CODES = 1024;

function oauthError(status: number, error: string, description: string): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

/**
 * Self-contained RS256 OIDC + PKCE identity provider strictly for local development
 * (`DEV_IDP_ENABLED=1`). Never enable in production deployments.
 */
export class DevIdpService implements IDevIdp {
  readonly issuer: string;

  readonly personas: readonly IDevIdpPersona[] = DEV_IDP_PERSONAS;

  private readonly config: IDevIdpConfig;

  private readonly codeTtlMs: number;

  private readonly now: () => number;

  private readonly codes = new Map<string, IStoredAuthCode>();

  private materialPromise: Promise<IRsaSigningMaterial> | null = null;

  constructor(config: IDevIdpConfig) {
    this.config = config;
    this.issuer = normalizeIssuer(config.issuer);
    this.codeTtlMs = Math.max(1_000, config.codeTtlMs ?? DEFAULT_CODE_TTL_MS);
    this.now = config.now ?? Date.now;
  }

  fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      return Promise.resolve(this.handleDiscovery());
    }
    if (request.method === 'GET' && url.pathname === '/jwks') {
      return this.handleJwks();
    }
    if (request.method === 'GET' && url.pathname === '/authorize') {
      return Promise.resolve(this.handleAuthorize(request, url));
    }
    if (request.method === 'POST' && url.pathname === '/token') {
      return this.handleToken(request);
    }
    return Promise.resolve(new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } }));
  }

  private getMaterial(): Promise<IRsaSigningMaterial> {
    this.materialPromise ??= loadOrGenerateSigningMaterial(this.config.privateJwkJson);
    return this.materialPromise;
  }

  private pruneCodes(at: number): void {
    for (const [key, entry] of this.codes) {
      if (entry.expiresAtMs <= at) this.codes.delete(key);
    }
    while (this.codes.size >= MAX_STORED_CODES) {
      const oldest = this.codes.keys().next().value;
      if (oldest === undefined) break;
      this.codes.delete(oldest);
    }
  }

  private handleDiscovery(): Response {
    return Response.json({
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      jwks_uri: `${this.issuer}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      grant_types_supported: ['authorization_code'],
      scopes_supported: ['openid', 'profile', 'email'],
    }, {
      headers: { 'cache-control': 'public, max-age=300' },
    });
  }

  private async handleJwks(): Promise<Response> {
    const material = await this.getMaterial();
    return Response.json(
      { keys: [material.publicJwk] },
      { headers: { 'cache-control': 'public, max-age=300' } },
    );
  }

  private parseAuthorizeParams(url: URL): IAuthorizeParams | Response {
    const responseType = url.searchParams.get('response_type');
    const clientId = url.searchParams.get('client_id');
    const redirectUri = url.searchParams.get('redirect_uri');
    const codeChallenge = url.searchParams.get('code_challenge');
    const codeChallengeMethod = url.searchParams.get('code_challenge_method');

    if (responseType !== 'code') {
      return oauthError(400, 'unsupported_response_type', 'Only response_type=code is supported');
    }
    if (!clientId || clientId !== this.config.clientId) {
      return oauthError(400, 'unauthorized_client', 'Unknown client_id');
    }
    if (!redirectUri || !isValidRedirectUri(redirectUri)) {
      return oauthError(400, 'invalid_request', 'Invalid redirect_uri');
    }
    if (codeChallenge && codeChallengeMethod !== 'S256') {
      return oauthError(400, 'invalid_request', 'Only S256 PKCE code_challenge_method is supported');
    }
    return {
      clientId,
      redirectUri,
      state: url.searchParams.get('state'),
      nonce: url.searchParams.get('nonce') || null,
      codeChallenge: codeChallenge || null,
    };
  }

  private handleAuthorize(request: Request, url: URL): Response {
    const parsed = this.parseAuthorizeParams(url);
    if (parsed instanceof Response) return parsed;

    const personaId = url.searchParams.get('persona')?.trim()
      || request.headers.get('x-dev-idp-persona')?.trim()
      || '';
    if (!personaId) {
      return new Response(renderPersonaPickerHtml(url), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    const persona = DEV_IDP_PERSONA_BY_ID.get(personaId);
    if (!persona) {
      return oauthError(400, 'invalid_request', `Unknown dev persona: ${personaId}`);
    }

    const at = this.now();
    this.pruneCodes(at);
    const code = randomToken(32);
    this.codes.set(code, {
      persona,
      clientId: parsed.clientId,
      redirectUri: parsed.redirectUri,
      nonce: parsed.nonce,
      codeChallenge: parsed.codeChallenge,
      expiresAtMs: at + this.codeTtlMs,
    });

    const target = new URL(parsed.redirectUri);
    target.searchParams.set('code', code);
    if (parsed.state) target.searchParams.set('state', parsed.state);
    return new Response(null, {
      status: 302,
      headers: { location: target.toString(), 'cache-control': 'no-store' },
    });
  }

  private authenticateClient(request: Request, form: URLSearchParams): string | Response {
    const basic = parseBasicClientAuth(request.headers.get('authorization'));
    const clientId = basic?.clientId ?? form.get('client_id') ?? '';
    const clientSecret = basic?.clientSecret ?? form.get('client_secret') ?? '';
    if (clientId !== this.config.clientId || clientSecret !== this.config.clientSecret) {
      return oauthError(401, 'invalid_client', 'Client authentication failed');
    }
    return clientId;
  }

  private async verifyPkce(stored: IStoredAuthCode, codeVerifier: string): Promise<Response | null> {
    if (!stored.codeChallenge) return null;
    if (!codeVerifier) {
      return oauthError(400, 'invalid_grant', 'Missing PKCE code_verifier');
    }
    const computed = await computeS256Challenge(codeVerifier);
    return computed === stored.codeChallenge
      ? null
      : oauthError(400, 'invalid_grant', 'PKCE code_verifier mismatch');
  }

  private async handleToken(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    if (form.get('grant_type') !== 'authorization_code') {
      return oauthError(400, 'unsupported_grant_type', 'Only authorization_code grant is supported');
    }

    const clientId = this.authenticateClient(request, form);
    if (clientId instanceof Response) return clientId;

    const code = form.get('code') ?? '';
    const redirectUri = form.get('redirect_uri') ?? '';
    const stored = this.codes.get(code);
    // Single-use authorization codes are always consumed on first attempt.
    this.codes.delete(code);

    const at = this.now();
    if (!stored || stored.expiresAtMs <= at) {
      return oauthError(400, 'invalid_grant', 'Authorization code is invalid or expired');
    }
    if (stored.clientId !== clientId || stored.redirectUri !== redirectUri) {
      return oauthError(400, 'invalid_grant', 'Authorization code binding mismatch');
    }
    const pkceError = await this.verifyPkce(stored, form.get('code_verifier') ?? '');
    if (pkceError) return pkceError;

    const nowSec = Math.floor(at / 1000);
    const material = await this.getMaterial();
    const idToken = await signJwtRs256(material, {
      iss: this.issuer,
      sub: stored.persona.sub,
      aud: clientId,
      exp: nowSec + 3600,
      iat: nowSec,
      ...(stored.nonce ? { nonce: stored.nonce } : {}),
      email: stored.persona.email,
      email_verified: true,
      name: stored.persona.name,
    });

    return Response.json({
      access_token: `dev-access-${randomToken(24)}`,
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: idToken,
    }, {
      headers: { 'cache-control': 'no-store' },
    });
  }
}

/**
 * Creates a self-contained RS256 OIDC + PKCE identity provider strictly for local development
 * (`DEV_IDP_ENABLED=1`). Never enable in production deployments.
 */
export function createDevIdp(config: IDevIdpConfig): IDevIdp {
  return new DevIdpService(config);
}
