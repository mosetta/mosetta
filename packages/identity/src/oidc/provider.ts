import * as oauth from 'oauth4webapi';
import { IdentityError } from '../errors/identityError';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { AccessPassPolicy, identityNow } from '../access/policy';
import type { TIdentityClock } from '../access/model';
import type { IOidcAttemptStore, IOidcConfig, IOidcIdentity, IOidcResult, IOidcStart } from './model';

/** One configured OIDC provider; external identities are always the exact issuer/subject pair. */
export class OidcProvider {
  private readonly issuer: URL;

  private readonly client: oauth.Client;

  private readonly authenticate: oauth.ClientAuth;

  private readonly callbacks: ReadonlySet<string>;

  private readonly ttl: number;

  private readonly discoveryTtl: number;

  private readonly timeout: number;

  private metadata: { value: oauth.AuthorizationServer; expiresAt: number } | null = null;

  constructor(
    config: IOidcConfig,
    private readonly attempts: IOidcAttemptStore,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: TIdentityClock = identityNow,
  ) {
    this.issuer = OidcProvider.endpoint(config.issuer, true);
    this.client = { client_id: config.clientId, id_token_signed_response_alg: config.idTokenAlgorithm ?? 'RS256' };
    this.ttl = config.attemptTtlSeconds ?? 600;
    this.discoveryTtl = config.discoveryTtlSeconds ?? 600;
    this.timeout = config.timeoutMs ?? 5000;
    if (!AccessPassPolicy.text(config.clientId, 512) || !AccessPassPolicy.text(config.clientSecret, 4096)
      || !['RS256', 'ES256'].includes(this.client.id_token_signed_response_alg!)
      || config.clientAuthentication !== undefined && !['client_secret_basic', 'client_secret_post'].includes(config.clientAuthentication)
      || !Array.isArray(config.redirectUris) || !config.redirectUris.length || config.redirectUris.length > 16
      || !Number.isSafeInteger(this.ttl) || this.ttl < 1 || this.ttl > 3600
      || !Number.isSafeInteger(this.discoveryTtl) || this.discoveryTtl < 0 || this.discoveryTtl > 86400
      || !Number.isSafeInteger(this.timeout) || this.timeout < 1 || this.timeout > 60_000) throw new IdentityError('INVALID_CONFIG');
    this.authenticate = config.clientAuthentication === 'client_secret_post'
      ? oauth.ClientSecretPost(config.clientSecret) : oauth.ClientSecretBasic(config.clientSecret);
    this.callbacks = new Set(config.redirectUris.map((uri) => OidcProvider.endpoint(uri, true).href));
  }

  private static endpoint(value: unknown, config = false): URL {
    try {
      if (!AccessPassPolicy.text(value, 2048)) throw new Error('Invalid endpoint');
      const url = new URL(value);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)
        || url.username || url.password || url.search || url.hash) throw new Error('Invalid endpoint');
      return url;
    } catch {
      throw new IdentityError(config ? 'INVALID_CONFIG' : 'IDENTITY_UNAVAILABLE');
    }
  }

  private async request(input: string, init: RequestInit): Promise<Response> {
    OidcProvider.endpoint(input);
    try {
      const response = await this.fetchImpl(input, { ...init, redirect: 'manual', signal: AbortSignal.timeout(this.timeout) });
      if (response.status >= 300 && response.status < 400 || response.status >= 500 || response.status === 429) {
        await response.body?.cancel();
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      return response;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private options() {
    return { [oauth.customFetch]: (url: string, init: RequestInit) => this.request(url, init), [oauth.allowInsecureRequests]: this.issuer.protocol === 'http:' };
  }

  private async discovery(): Promise<oauth.AuthorizationServer> {
    const now = this.now();
    if (this.metadata && now < this.metadata.expiresAt) return this.metadata.value;
    this.metadata = null;
    try {
      const response = await oauth.discoveryRequest(this.issuer, this.options());
      const value = await oauth.processDiscoveryResponse(this.issuer, response);
      OidcProvider.endpoint(value.authorization_endpoint);
      OidcProvider.endpoint(value.token_endpoint);
      OidcProvider.endpoint(value.jwks_uri);
      if (!value.response_types_supported?.includes('code') || !value.subject_types_supported?.length
        || value.code_challenge_methods_supported && !value.code_challenge_methods_supported.includes('S256')) throw new IdentityError('IDENTITY_UNAVAILABLE');
      this.metadata = { value, expiresAt: now + this.discoveryTtl };
      return value;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async begin(redirectUri: string, returnTo: string): Promise<IOidcStart> {
    if (!this.callbacks.has(redirectUri) || !AccessPassPolicy.text(returnTo, 4096)) throw new IdentityError('INVALID_SIGN_IN');
    const metadata = await this.discovery();
    const state = oauth.generateRandomState();
    const browserToken = oauth.generateRandomState();
    const nonce = oauth.generateRandomNonce();
    const verifier = oauth.generateRandomCodeVerifier();
    const expiresAt = this.now() + this.ttl;
    const url = new URL(metadata.authorization_endpoint!);
    url.search = new URLSearchParams({ client_id: this.client.client_id, response_type: 'code', scope: 'openid profile email',
      redirect_uri: redirectUri, state, nonce, code_challenge_method: 'S256', code_challenge: await oauth.calculatePKCECodeChallenge(verifier) }).toString();
    await this.attempts.create({ state, browserDigest: await IdentitySecrets.hash(browserToken), nonce, verifier, redirectUri, returnTo, expiresAt });
    return { url: url.href, state, browserToken, expiresAt };
  }

  private static identity(claims: oauth.IDToken): IOidcIdentity {
    if (!AccessPassPolicy.text(claims.sub, 512)) throw new IdentityError('INVALID_SIGN_IN');
    return { issuer: claims.iss, subject: claims.sub, emailVerified: claims.email_verified === true,
      ...(AccessPassPolicy.text(claims.name, 512) ? { name: claims.name } : {}),
      ...(AccessPassPolicy.text(claims.email, 512) ? { email: claims.email } : {}),
    };
  }

  async finish(query: URLSearchParams, browserToken: string): Promise<IOidcResult> {
    const state = query.get('state');
    if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(browserToken)) throw new IdentityError('INVALID_SIGN_IN');
    const attempt = await this.attempts.consume(state, await IdentitySecrets.hash(browserToken), this.now());
    if (!attempt || attempt.expiresAt <= this.now() || !this.callbacks.has(attempt.redirectUri)) throw new IdentityError('INVALID_SIGN_IN');
    const metadata = await this.discovery();
    let phase = 'authorization_response';
    try {
      const parameters = oauth.validateAuthResponse(metadata, this.client, query, attempt.state);
      phase = 'code_exchange';
      const response = await oauth.authorizationCodeGrantRequest(metadata, this.client, this.authenticate, parameters, attempt.redirectUri, attempt.verifier, this.options());
      phase = 'claims';
      const result = await oauth.processAuthorizationCodeResponse(metadata, this.client, response, { expectedNonce: attempt.nonce, requireIdToken: true });
      phase = 'signature';
      await oauth.validateApplicationLevelSignature(metadata, response, this.options());
      phase = 'identity';
      return { identity: OidcProvider.identity(oauth.getValidatedIdTokenClaims(result)!), returnTo: attempt.returnTo };
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const cause = error instanceof oauth.OperationProcessingError ? error.cause : undefined;
      const claim = cause && typeof cause === 'object' && 'claim' in cause ? cause.claim
        : error instanceof oauth.OperationProcessingError
          ? /^JWT "(nonce|aud|iss|exp|iat|sub|auth_time)" \([a-z ]+\) claim missing$/.exec(error.message)?.[1] : undefined;
      const upstream = error instanceof oauth.ResponseBodyError || error instanceof oauth.AuthorizationResponseError ? error.error : undefined;
      console.warn('OIDC callback rejected', { phase,
        ...(typeof code === 'string' && [oauth.AUTHORIZATION_RESPONSE_ERROR, oauth.RESPONSE_BODY_ERROR, oauth.WWW_AUTHENTICATE_CHALLENGE,
          oauth.INVALID_RESPONSE, oauth.INVALID_REQUEST, oauth.JWT_CLAIM_COMPARISON, oauth.JWT_TIMESTAMP_CHECK, oauth.KEY_SELECTION,
          oauth.PARSE_ERROR, oauth.RESPONSE_IS_NOT_JSON, oauth.RESPONSE_IS_NOT_CONFORM, oauth.MISSING_SERVER_METADATA,
          oauth.INVALID_SERVER_METADATA, oauth.UNSUPPORTED_OPERATION].includes(code) ? { code } : {}),
        ...(typeof claim === 'string' && ['nonce', 'aud', 'iss', 'exp', 'iat', 'nbf', 'azp', 'sub', 'auth_time'].includes(claim) ? { claim } : {}),
        ...(upstream && ['invalid_grant', 'invalid_client', 'invalid_request', 'unauthorized_client', 'unsupported_grant_type',
          'invalid_scope', 'access_denied', 'server_error', 'temporarily_unavailable'].includes(upstream) ? { error: upstream } : {}),
      });
      if (error instanceof IdentityError) throw error;
      if (error instanceof oauth.ResponseBodyError
        && ['invalid_client', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'server_error', 'temporarily_unavailable'].includes(error.error)) {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      throw new IdentityError('INVALID_SIGN_IN');
    }
  }
}
