import { toBase64 } from '../internal/httpHelpers';

export const PASSPORT_COOKIE = 'mz_seg';
export const MAX_TTL_SEC = 31_536_000;
const encoder = new TextEncoder();
const ALGORITHM = { name: 'HMAC', hash: 'SHA-256' };

export interface IVariantPassport {
  readonly visitorId: string;
  readonly subjectHash: string;
  readonly entries: Record<string, [branch: string, expires: number]>;
}

function encode(bytes: ArrayBuffer): string {
  return toBase64(new Uint8Array(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

function cookieOf(request: Request): string | undefined {
  const name = PASSPORT_COOKIE + '=';
  return request.headers.get('cookie')?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(name))?.slice(name.length);
}

/** The host key never enters an action, isolate, or cache. Local runners without a secret
 * own an ephemeral key. A pooled runner retains only key material, never request state. */
export class VariantPassportCodec {
  private localSecret?: string;

  private cached?: { secret?: string; key: CryptoKey };

  async key(secret?: string): Promise<CryptoKey> {
    if (this.cached && this.cached.secret === secret) return this.cached.key;
    const material = encoder.encode(secret || (this.localSecret ??= crypto.randomUUID()));
    const key = await crypto.subtle.importKey('raw', material, ALGORITHM, false, ['sign', 'verify']);
    this.cached = { secret, key };
    return key;
  }

  private async verify(key: CryptoKey, scope: string, cookie: string | undefined): Promise<IVariantPassport | null> {
    if (!cookie || cookie.length > 3900) return null;
    const [payload, signature, extra] = cookie.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    try {
      const mac = decode(signature);
      if (encode(mac.buffer) !== signature) return null;
      const valid = await crypto.subtle.verify('HMAC', key, mac, encoder.encode('mz_seg:v1:' + scope + ':' + payload));
      return valid ? JSON.parse(atob(payload)) as IVariantPassport : null;
    } catch {
      // fallback: an invalid cookie is a new visitor, never an identity assertion.
      return null;
    }
  }

  async read(key: CryptoKey, scope: string, input: { request: Request; userId?: string; now: number }): Promise<IVariantPassport> {
    const saved = await this.verify(key, scope, cookieOf(input.request));
    const subjectHash = input.userId
      ? encode(await crypto.subtle.sign('HMAC', key, encoder.encode('mz_subject:v1:' + scope + ':' + input.userId)))
      : 'anon';
    const entries = saved?.subjectHash === subjectHash ? saved.entries : {};
    for (const [id, [, expires]] of Object.entries(entries)) {
      if (expires <= input.now) delete entries[id];
    }
    return { visitorId: saved?.visitorId ?? crypto.randomUUID(), subjectHash, entries };
  }

  async write(key: CryptoKey, scope: string, input: { passport: IVariantPassport; ids: readonly string[]; secure: boolean }): Promise<string> {
    // All values are bounded ASCII. Prefer the current page when old visits fill the cookie.
    const { passport, ids, secure } = input;
    const entries = { ...passport.entries };
    const current = new Set(ids);
    const ordered = Object.keys(entries).sort((a, b) => Number(current.has(a)) - Number(current.has(b)));
    let payload = btoa(JSON.stringify({ ...passport, entries }));
    for (const id of ordered) {
      if (payload.length <= 3800) break;
      delete entries[id];
      payload = btoa(JSON.stringify({ ...passport, entries }));
    }
    const mac = await crypto.subtle.sign('HMAC', key, encoder.encode('mz_seg:v1:' + scope + ':' + payload));
    return PASSPORT_COOKIE + '=' + payload + '.' + encode(mac) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + MAX_TTL_SEC + (secure ? '; Secure' : '');
  }
}
