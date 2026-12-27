import type { INativeWorkerEnv } from '../sqlAdapter';

interface IIdpSigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: JsonWebKey & { readonly kid: string; readonly alg: string; readonly use: string };
}

interface IStoredCode {
  readonly sub: string;
  readonly email: string;
  readonly name: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly nonce: string | null;
  readonly expiresAt: number;
}

const PERSONAS: Readonly<Record<string, { readonly sub: string; readonly email: string; readonly name: string }>> = {
  owner: { sub: 'dev-owner', email: 'owner@mosetta.local', name: 'Local Owner' },
  editor: { sub: 'dev-editor', email: 'editor@mosetta.local', name: 'Local Editor' },
};

let cachedKey: Promise<IIdpSigningKey> | null = null;
const issuedCodes = new Map<string, IStoredCode>();

function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

function b64urlJson(value: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

async function getSigningKey(): Promise<IIdpSigningKey> {
  if (!cachedKey) {
    cachedKey = (async () => {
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
      const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
      const kid = 'dev-idp-rs256-1';
      return {
        kid,
        privateKey: pair.privateKey,
        publicJwk: { ...jwk, kid, alg: 'RS256', use: 'sig' },
      };
    })();
  }
  return cachedKey;
}

async function signRs256Jwt(key: IIdpSigningKey, claims: Record<string, unknown>): Promise<string> {
  const header = b64urlJson({ alg: 'RS256', typ: 'JWT', kid: key.kid });
  const payload = b64urlJson(claims);
  const input = `${header}.${payload}`;
  const sig = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    key.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

function handleAuthorize(url: URL, expectedClientId: string): Response {
  const clientId = url.searchParams.get('client_id') ?? '';
  const redirectUri = url.searchParams.get('redirect_uri') ?? '';
  const personaKey = url.searchParams.get('persona') ?? 'owner';
  const persona = PERSONAS[personaKey];
  if (clientId !== expectedClientId || !redirectUri || !persona) {
    return Response.json({ error: 'invalid_request' }, { status: 400 });
  }
  const code = crypto.randomUUID().replaceAll('-', '');
  issuedCodes.set(code, {
    ...persona,
    clientId,
    redirectUri,
    nonce: url.searchParams.get('nonce'),
    expiresAt: Date.now() + 300_000,
  });
  const target = new URL(redirectUri);
  target.searchParams.set('code', code);
  const state = url.searchParams.get('state');
  if (state) target.searchParams.set('state', state);
  return new Response(null, { status: 302, headers: { location: target.toString(), 'cache-control': 'no-store' } });
}

async function handleToken(request: Request, issuer: string, expectedClientId: string): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const code = form.get('code') ?? '';
  const stored = issuedCodes.get(code);
  issuedCodes.delete(code);
  if (!stored || stored.expiresAt <= Date.now() || stored.clientId !== expectedClientId) {
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  }
  const key = await getSigningKey();
  const nowSec = Math.floor(Date.now() / 1000);
  const idToken = await signRs256Jwt(key, {
    iss: issuer,
    sub: stored.sub,
    aud: stored.clientId,
    iat: nowSec,
    exp: nowSec + 3600,
    email: stored.email,
    email_verified: true,
    name: stored.name,
    ...(stored.nonce ? { nonce: stored.nonce } : {}),
  });
  return Response.json(
    { access_token: `dev-${code}`, token_type: 'Bearer', expires_in: 3600, id_token: idToken },
    { headers: { 'cache-control': 'no-store' } },
  );
}

/** System role `sys:idp` — pure Web-Crypto RS256 OIDC Dev IdP running in a `mosetta-rt` V8 isolate. */
export async function handleIdpRequest(request: Request, env: INativeWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const issuer = (await env.SECRETS.get('OIDC_ISSUER')) ?? url.origin;
  const clientId = (await env.SECRETS.get('OIDC_CLIENT_ID')) ?? 'mosetta-local';

  if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
    return Response.json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ['code'],
      id_token_signing_alg_values_supported: ['RS256'],
      grant_types_supported: ['authorization_code'],
    });
  }
  if (request.method === 'GET' && url.pathname === '/jwks') {
    const key = await getSigningKey();
    return Response.json({ keys: [key.publicJwk] });
  }
  if (request.method === 'GET' && url.pathname === '/authorize') {
    return handleAuthorize(url, clientId);
  }
  if (request.method === 'POST' && url.pathname === '/token') {
    return handleToken(request, issuer, clientId);
  }
  return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
}

export default {
  fetch: handleIdpRequest,
};
