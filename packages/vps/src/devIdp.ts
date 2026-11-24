export interface IDevIdpPersona {
  readonly id: 'owner' | 'editor' | 'viewer' | 'newcomer';
  readonly sub: string;
  readonly email: string;
  readonly name: string;
}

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

interface IRsaSigningMaterial {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: JsonWebKey & { readonly kid: string; readonly alg: 'RS256'; readonly use: 'sig' };
}

export const DEV_IDP_PERSONAS: readonly IDevIdpPersona[] = Object.freeze([
  Object.freeze({ id: 'owner', sub: 'dev-owner', email: 'owner@mosetta.localhost', name: 'Local Owner' }),
  Object.freeze({ id: 'editor', sub: 'dev-editor', email: 'editor@mosetta.localhost', name: 'Local Editor' }),
  Object.freeze({ id: 'viewer', sub: 'dev-viewer', email: 'viewer@mosetta.localhost', name: 'Local Viewer' }),
  Object.freeze({ id: 'newcomer', sub: 'dev-newcomer', email: 'newcomer@mosetta.localhost', name: 'Local Newcomer' }),
]);

const DEFAULT_CODE_TTL_MS = 300_000;
const MAX_STORED_CODES = 1024;
const PERSONA_BY_ID = new Map<string, IDevIdpPersona>(DEV_IDP_PERSONAS.map((persona) => [persona.id, persona]));

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function encodeJsonBase64Url(value: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;');
}

function normalizeIssuer(raw: string): string {
  const parsed = new URL(raw.trim());
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${trimmedPath}`;
}

function isValidRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.hash;
  } catch {
    return false;
  }
}

async function computeS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

async function loadOrGenerateSigningMaterial(privateJwkJson?: string): Promise<IRsaSigningMaterial> {
  const algParams = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
  if (privateJwkJson?.trim()) {
    const parsed = JSON.parse(privateJwkJson) as JsonWebKey & { kid?: string };
    if (parsed.kty !== 'RSA' || typeof parsed.n !== 'string' || typeof parsed.e !== 'string') {
      throw new Error('DEV_IDP_PRIVATE_JWK must be a valid RSA JWK');
    }
    const kid = typeof parsed.kid === 'string' && parsed.kid.trim() ? parsed.kid.trim() : 'dev-idp-rsa-1';
    const privateKey = await crypto.subtle.importKey('jwk', parsed, algParams, false, ['sign']);
    const publicJwk: JsonWebKey & { readonly kid: string; readonly alg: 'RS256'; readonly use: 'sig' } = {
      kty: 'RSA',
      n: parsed.n,
      e: parsed.e,
      alg: 'RS256',
      use: 'sig',
      kid,
    };
    return { kid, privateKey, publicJwk };
  }

  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const kid = `dev-idp-${randomToken(8)}`;
  const publicJwk: JsonWebKey & { readonly kid: string; readonly alg: 'RS256'; readonly use: 'sig' } = {
    kty: 'RSA',
    n: exported.n,
    e: exported.e,
    alg: 'RS256',
    use: 'sig',
    kid,
  };
  return { kid, privateKey: pair.privateKey, publicJwk };
}

async function signJwtRs256(
  material: IRsaSigningMaterial,
  payload: Record<string, unknown>,
): Promise<string> {
  const headerSegment = encodeJsonBase64Url({ alg: 'RS256', typ: 'JWT', kid: material.kid });
  const payloadSegment = encodeJsonBase64Url(payload);
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    material.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
}

function parseBasicClientAuth(header: string | null): { readonly clientId: string; readonly clientSecret: string } | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match) return null;
  try {
    const decoded = atob(match[1]);
    const sep = decoded.indexOf(':');
    if (sep < 0) return null;
    const rawId = decoded.slice(0, sep);
    const rawSecret = decoded.slice(sep + 1);
    // RFC 6749 section 2.3.1 applies application/x-www-form-urlencoded encoding to Basic credentials.
    const unescapeForm = (value: string) => decodeURIComponent(value.replace(/\+/g, '%20'));
    return { clientId: unescapeForm(rawId), clientSecret: unescapeForm(rawSecret) };
  } catch {
    return null;
  }
}

function oauthError(status: number, error: string, description: string): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

function renderPersonaPickerHtml(requestUrl: URL): string {
  const buttons = DEV_IDP_PERSONAS.map((persona) => {
    const target = new URL(requestUrl.toString());
    target.searchParams.set('persona', persona.id);
    return `<li><a class="persona-btn" href="${escapeHtml(target.pathname + target.search)}">`
      + `<strong>${escapeHtml(persona.name)}</strong>`
      + `<span>${escapeHtml(persona.email)} (${escapeHtml(persona.sub)})</span>`
      + '</a></li>';
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Mosetta Local Dev Sign-In</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; }
  main { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; width: 100%; max-width: 420px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 20px; color: #94a3b8; font-size: 14px; }
  ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
  .persona-btn { display: flex; flex-direction: column; gap: 2px; padding: 12px 14px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; text-decoration: none; }
  .persona-btn:hover { border-color: #38bdf8; background: #172554; }
  .persona-btn span { font-size: 12px; color: #94a3b8; }
</style>
</head>
<body>
<main>
  <h1>Mosetta Dev Identity Provider</h1>
  <p>Select a local development persona to continue sign-in.</p>
  <ul>
    ${buttons}
  </ul>
</main>
</body>
</html>`;
}

/**
 * Creates a self-contained RS256 OIDC + PKCE identity provider strictly for local development
 * (`DEV_IDP_ENABLED=1`). Never enable in production deployments.
 */
export function createDevIdp(config: IDevIdpConfig): IDevIdp {
  const issuer = normalizeIssuer(config.issuer);
  const codeTtlMs = Math.max(1_000, config.codeTtlMs ?? DEFAULT_CODE_TTL_MS);
  const now = config.now ?? Date.now;
  const codes = new Map<string, IStoredAuthCode>();
  let materialPromise: Promise<IRsaSigningMaterial> | null = null;

  const getMaterial = (): Promise<IRsaSigningMaterial> => {
    materialPromise ??= loadOrGenerateSigningMaterial(config.privateJwkJson);
    return materialPromise;
  };

  const pruneCodes = (at: number): void => {
    for (const [key, entry] of codes) {
      if (entry.expiresAtMs <= at) codes.delete(key);
    }
    while (codes.size >= MAX_STORED_CODES) {
      const oldest = codes.keys().next().value;
      if (oldest === undefined) break;
      codes.delete(oldest);
    }
  };

  const handleDiscovery = (): Response => Response.json({
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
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

  const handleJwks = async (): Promise<Response> => {
    const material = await getMaterial();
    return Response.json(
      { keys: [material.publicJwk] },
      { headers: { 'cache-control': 'public, max-age=300' } },
    );
  };

  const handleAuthorize = (request: Request, url: URL): Response => {
    const responseType = url.searchParams.get('response_type');
    const clientId = url.searchParams.get('client_id');
    const redirectUri = url.searchParams.get('redirect_uri');
    const state = url.searchParams.get('state');
    const nonce = url.searchParams.get('nonce');
    const codeChallenge = url.searchParams.get('code_challenge');
    const codeChallengeMethod = url.searchParams.get('code_challenge_method');

    if (responseType !== 'code') {
      return oauthError(400, 'unsupported_response_type', 'Only response_type=code is supported');
    }
    if (!clientId || clientId !== config.clientId) {
      return oauthError(400, 'unauthorized_client', 'Unknown client_id');
    }
    if (!redirectUri || !isValidRedirectUri(redirectUri)) {
      return oauthError(400, 'invalid_request', 'Invalid redirect_uri');
    }
    if (codeChallenge && codeChallengeMethod !== 'S256') {
      return oauthError(400, 'invalid_request', 'Only S256 PKCE code_challenge_method is supported');
    }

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

    const persona = PERSONA_BY_ID.get(personaId);
    if (!persona) {
      return oauthError(400, 'invalid_request', `Unknown dev persona: ${personaId}`);
    }

    const at = now();
    pruneCodes(at);
    const code = randomToken(32);
    codes.set(code, {
      persona,
      clientId,
      redirectUri,
      nonce: nonce || null,
      codeChallenge: codeChallenge || null,
      expiresAtMs: at + codeTtlMs,
    });

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    return new Response(null, {
      status: 302,
      headers: {
        location: target.toString(),
        'cache-control': 'no-store',
      },
    });
  };

  const handleToken = async (request: Request): Promise<Response> => {
    const form = new URLSearchParams(await request.text());
    const grantType = form.get('grant_type');
    if (grantType !== 'authorization_code') {
      return oauthError(400, 'unsupported_grant_type', 'Only authorization_code grant is supported');
    }

    const basic = parseBasicClientAuth(request.headers.get('authorization'));
    const clientId = basic?.clientId ?? form.get('client_id') ?? '';
    const clientSecret = basic?.clientSecret ?? form.get('client_secret') ?? '';
    if (clientId !== config.clientId || clientSecret !== config.clientSecret) {
      return oauthError(401, 'invalid_client', 'Client authentication failed');
    }

    const code = form.get('code') ?? '';
    const redirectUri = form.get('redirect_uri') ?? '';
    const codeVerifier = form.get('code_verifier') ?? '';
    const stored = codes.get(code);
    // Single-use authorization codes are always consumed on first attempt.
    codes.delete(code);

    const at = now();
    if (!stored || stored.expiresAtMs <= at) {
      return oauthError(400, 'invalid_grant', 'Authorization code is invalid or expired');
    }
    if (stored.clientId !== clientId || stored.redirectUri !== redirectUri) {
      return oauthError(400, 'invalid_grant', 'Authorization code binding mismatch');
    }
    if (stored.codeChallenge) {
      if (!codeVerifier) {
        return oauthError(400, 'invalid_grant', 'Missing PKCE code_verifier');
      }
      const computed = await computeS256Challenge(codeVerifier);
      if (computed !== stored.codeChallenge) {
        return oauthError(400, 'invalid_grant', 'PKCE code_verifier mismatch');
      }
    }

    const nowSec = Math.floor(at / 1000);
    const material = await getMaterial();
    const idToken = await signJwtRs256(material, {
      iss: issuer,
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
  };

  return {
    issuer,
    personas: DEV_IDP_PERSONAS,
    fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
        return Promise.resolve(handleDiscovery());
      }
      if (request.method === 'GET' && url.pathname === '/jwks') {
        return handleJwks();
      }
      if (request.method === 'GET' && url.pathname === '/authorize') {
        return Promise.resolve(handleAuthorize(request, url));
      }
      if (request.method === 'POST' && url.pathname === '/token') {
        return handleToken(request);
      }
      return Promise.resolve(new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } }));
    },
  };
}
