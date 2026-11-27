import type { IIngestTokenPayload } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): Uint8Array | null {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

/**
 * Sign a short-lived browser ingest token (HMAC-SHA256) so telemetry-ingest can authenticate
 * projectId and traceId in memory with zero database calls.
 */
export async function signIngestToken(payload: IIngestTokenPayload, secret: string): Promise<string> {
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
  return `mst_${body}.${toBase64Url(sig)}`;
}

/** Verify and decode a browser ingest token; returns null when malformed, tampered, or expired. */
export async function verifyIngestToken(token: string, secret: string, nowMs: number = Date.now()): Promise<IIngestTokenPayload | null> {
  if (!token || !secret || !token.startsWith('mst_')) return null;
  const rest = token.slice(4);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1) return null;
  const body = rest.slice(0, dot);
  const sigBytes = fromBase64Url(rest.slice(dot + 1));
  if (!sigBytes) return null;
  const key = await importHmacKey(secret);
  const ok = await crypto.subtle.verify('HMAC', key, sigBytes as BufferSource, encoder.encode(body));
  if (!ok) return null;
  const rawBytes = fromBase64Url(body);
  if (!rawBytes) return null;
  try {
    const parsed = JSON.parse(decoder.decode(rawBytes)) as Partial<IIngestTokenPayload>;
    if (typeof parsed.projectId !== 'string' || !parsed.projectId) return null;
    if (typeof parsed.traceId !== 'string' || !parsed.traceId) return null;
    if (typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)) return null;
    if (parsed.exp * 1000 < nowMs) return null;
    return {
      projectId: parsed.projectId,
      traceId: parsed.traceId,
      ...(typeof parsed.route === 'string' ? { route: parsed.route } : {}),
      ...(typeof parsed.pageId === 'string' ? { pageId: parsed.pageId } : {}),
      ...(typeof parsed.visitorHash === 'string' ? { visitorHash: parsed.visitorHash } : {}),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

/**
 * Compute a cookie-less daily visitor hash (SHA-256 with rotating day salt) without storing IP/UA.
 */
export async function dailyVisitorHash(
  secret: string,
  projectId: string,
  ip: string,
  userAgent: string,
  nowMs: number = Date.now(),
): Promise<string> {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const data = encoder.encode(`${day}|${secret}|${projectId}|${ip}|${userAgent.slice(0, 200)}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `v_${hex}`;
}
