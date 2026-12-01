// Layer 1 local-only dev OIDC provider invariants (shared with `devIdp.ts`):
// - `DevIdpService` and its static persona picker are strictly for `deploy/local` development/testing
//   and MUST NEVER be enabled in staging or production VPS deployments.
// - Uses Web Crypto RS256 signing (`DEV_IDP_PRIVATE_JWK` or ephemeral keypair) with zero external
//   dependencies so local OIDC flows exercise the exact same JWT/JWKS seam as production providers.
import { VpsIdpError } from './errors';
import { encodeJsonBase64Url, randomToken, toBase64Url } from './vpsEncoding';

export interface IDevIdpPersona {
  readonly id: 'owner' | 'editor' | 'viewer' | 'newcomer';
  readonly sub: string;
  readonly email: string;
  readonly name: string;
}

export interface IRsaSigningMaterial {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: JsonWebKey & { readonly kid: string; readonly alg: 'RS256'; readonly use: 'sig' };
}

export interface IBasicClientCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export const DEV_IDP_PERSONAS: readonly IDevIdpPersona[] = Object.freeze([
  Object.freeze({ id: 'owner', sub: 'dev-owner', email: 'owner@mosetta.localhost', name: 'Local Owner' }),
  Object.freeze({ id: 'editor', sub: 'dev-editor', email: 'editor@mosetta.localhost', name: 'Local Editor' }),
  Object.freeze({ id: 'viewer', sub: 'dev-viewer', email: 'viewer@mosetta.localhost', name: 'Local Viewer' }),
  Object.freeze({ id: 'newcomer', sub: 'dev-newcomer', email: 'newcomer@mosetta.localhost', name: 'Local Newcomer' }),
]);

export const DEV_IDP_PERSONA_BY_ID: ReadonlyMap<string, IDevIdpPersona> = new Map<string, IDevIdpPersona>(
  DEV_IDP_PERSONAS.map((persona) => [persona.id, persona]),
);

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;');
}

export function normalizeIssuer(raw: string): string {
  const parsed = new URL(raw.trim());
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${trimmedPath}`;
}

export function isValidRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.hash;
  } catch {
    // fallback: malformed redirect URIs fail OAuth validation
    return false;
  }
}

export async function computeS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

export async function loadOrGenerateSigningMaterial(privateJwkJson?: string): Promise<IRsaSigningMaterial> {
  const algParams = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
  if (privateJwkJson?.trim()) {
    const parsed = JSON.parse(privateJwkJson) as JsonWebKey & { kid?: string };
    if (parsed.kty !== 'RSA' || typeof parsed.n !== 'string' || typeof parsed.e !== 'string') {
      throw new VpsIdpError('DEV_IDP_PRIVATE_JWK must be a valid RSA JWK');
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

export async function signJwtRs256(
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

export function parseBasicClientAuth(header: string | null): IBasicClientCredentials | null {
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
    const unescapeForm = (value: string): string => decodeURIComponent(value.replace(/\+/g, '%20'));
    return { clientId: unescapeForm(rawId), clientSecret: unescapeForm(rawSecret) };
  } catch {
    // fallback: malformed Basic credentials fail client authentication
    return null;
  }
}

export function renderPersonaPickerHtml(requestUrl: URL): string {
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
