import { isPreviewResourceGrant } from '@mosetta/server/previewGrant';
import type { IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import { HostPlatformValidationError } from '../errors';
export { SESSION_COOKIE } from '@mosetta/server-action/core';

export interface ISessionIdentity {
  readonly sub: string;
  readonly via: string;
  readonly login: string;
  readonly aud?: string;
  readonly email?: string;
  readonly name?: string;
}

export interface ISession extends ISessionIdentity {
  readonly iat: number;
  readonly exp: number;
}

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

const encoder = new TextEncoder();

const b64url = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const unb64url = (text: string): Uint8Array => {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
}

const same = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
};

/** `<payload>.<signature>`, both base64url */
export async function signSession(
  ...args: [identity: ISessionIdentity, secret: string, now?: Date, ttlSeconds?: number]
): Promise<string> {
  const [identity, secret, now = new Date(), ttlSeconds = SESSION_TTL_SECONDS] = args;
  const iat = Math.floor(now.getTime() / 1000);
  const session: ISession = { ...identity, iat, exp: iat + ttlSeconds };
  const payload = b64url(encoder.encode(JSON.stringify(session)));
  return `${payload}.${b64url(await hmac(secret, payload))}`;
}

/** A signed token of arbitrary JSON shape (`<payload>.<signature>`) for technical grants and proofs. */
export async function signToken(payload: Readonly<Record<string, unknown>>, secret: string): Promise<string> {
  const body = b64url(encoder.encode(JSON.stringify(payload)));
  return `${body}.${b64url(await hmac(secret, body))}`;
}

/** The payload of a token signed with `secret`, or null on bad shape or invalid signature. */
export async function verifyToken(token: string | null | undefined, secret: string): Promise<Record<string, unknown> | null> {
  if (!token || !secret) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  try {
    if (!same(unb64url(token.slice(dot + 1)), await hmac(secret, payload))) return null;
    const raw = JSON.parse(new TextDecoder().decode(unb64url(payload))) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  } catch {
    // fallback: malformed signature or JSON payload is rejected as an invalid token
    return null;
  }
}

function isValidSessionClaims(session: ISession | null | undefined, now: Date): session is ISession {
  if (!session || typeof session.sub !== 'string' || !session.sub) return false;
  if (typeof session.login !== 'string' || !session.login || typeof session.via !== 'string') return false;
  if (typeof session.exp !== 'number' || typeof session.iat !== 'number') return false;
  const t = Math.floor(now.getTime() / 1000);
  return t < session.exp && t + 60 >= session.iat;
}

/** The session inside a signed token, or null on bad shape, bad signature, or expiry. */
export async function verifySession(token: string | null | undefined, secret: string, now = new Date()): Promise<ISession | null> {
  if (!token || !secret) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  let signature: Uint8Array;
  try {
    signature = unb64url(token.slice(dot + 1));
  } catch {
    // fallback: malformed base64url signature is rejected as invalid
    return null;
  }
  if (!same(signature, await hmac(secret, payload))) return null;
  let session: ISession;
  try {
    session = JSON.parse(new TextDecoder().decode(unb64url(payload))) as ISession;
  } catch {
    // fallback: malformed JSON session payload is rejected as invalid
    return null;
  }
  return isValidSessionClaims(session, now) ? session : null;
}

export const personOf = (session: Pick<ISessionIdentity, 'sub' | 'via' | 'login'>): { readonly id: string; readonly via: string; readonly login: string } => ({
  id: session.sub, via: session.via, login: session.login,
});

export function cookieValues(request: Request, name: string): string[] {
  const values: string[] = [];
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== name) continue;
    try {
      values.push(decodeURIComponent(rest.join('=')));
    } catch {
      // safe: ignore malformed percent-encoding in foreign cookies
    }
  }
  return values;
}

export function cookieValue(request: Request, name: string): string | null {
  return cookieValues(request, name)[0] ?? null;
}

export function cookieHeader(name: string, value: string, opts: { domain?: string; maxAge: number }): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${opts.maxAge}; HttpOnly; Secure; SameSite=Lax${opts.domain ? `; Domain=${opts.domain}` : ''}`;
}

export interface IViewed {
  readonly previewToken: string | null;
  readonly override: string | null;
  readonly resource: IPreviewResourceGrant | null;
}

export const ANY_LOOK = '*';

const viewAudience = (host: string): string => `view:v2:${host.toLowerCase()}`;

function validViewed(value: unknown): value is IViewed {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as IViewed;
  return Object.keys(v).length === 3 && (v.previewToken === null || typeof v.previewToken === 'string' && /^[A-Za-z0-9.-]{3,160}$/.test(v.previewToken))
    && (v.override === null || typeof v.override === 'string' && v.override.length <= 8192)
    && (v.previewToken === null ? v.resource === null : isPreviewResourceGrant(v.resource));
}

export function signViewGrant(
  ...args: [by: ISessionIdentity, host: string, viewed: IViewed, secret: string, now: Date, ttlSeconds: number, mediaGrant?: string | null, projectId?: string | null]
): Promise<string> {
  const [by, host, viewed, secret, now, ttlSeconds, mediaGrant, projectId] = args;
  if (!validViewed(viewed)) throw new HostPlatformValidationError('A preview requires a sealed saved target');
  const claims = { sub: by.sub, via: by.via, login: by.login, aud: viewAudience(host), projectId: projectId ?? host.toLowerCase(), viewed, ...(mediaGrant ? { mediaGrant } : {}) };
  return signSession(claims, secret, now, ttlSeconds);
}

export async function verifyViewGrant(
  ...args: [token: string | null | undefined, host: string, secret: string, now?: Date, projectId?: string | null]
): Promise<{ grant: ISession; viewed: IViewed } | null> {
  const [token, host, secret, now = new Date(), projectId] = args;
  const grant = await verifySession(token, secret, now);
  const aud = grant?.aud;
  if (!grant || !aud) return null;
  const { viewed, projectId: bound } = grant as ISession & { readonly viewed?: unknown; readonly projectId?: unknown };
  if (aud !== viewAudience(host) || !validViewed(viewed)) return null;
  // Legacy document-only links have a separate, project-checked resource proof. Old look permissions do not.
  if (bound === undefined) return viewed.override === null && viewed.resource !== null ? { grant, viewed } : null;
  if (typeof bound !== 'string' || !bound || (projectId != null && bound !== projectId)) return null;
  return { grant, viewed };
}

export async function verifyPreviewGrant(
  ...args: [token: string | null | undefined, host: string, previewToken: string, secret: string, now?: Date, projectId?: string | null]
): Promise<ISession | null> {
  const [token, host, previewToken, secret, now = new Date(), projectId] = args;
  const verified = await verifyViewGrant(token, host, secret, now, projectId);
  return verified && verified.viewed.previewToken === previewToken ? verified.grant : null;
}

export async function verifyOverrideGrant(
  ...args: [token: string | null | undefined, host: string, override: string, secret: string, now?: Date, projectId?: string | null]
): Promise<ISession | null> {
  const [token, host, override, secret, now = new Date(), projectId] = args;
  const verified = await verifyViewGrant(token, host, secret, now, projectId);
  return verified && (verified.viewed.override === ANY_LOOK || verified.viewed.override === override) ? verified.grant : null;
}
