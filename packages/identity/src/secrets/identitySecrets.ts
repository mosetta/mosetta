const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

/** Secrets are generated and hashed here; storage and logs never receive their bearer value. */
export class IdentitySecrets {
  static encodeBase64Url(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  static random(): string {
    return IdentitySecrets.encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  }

  static async hash(value: string): Promise<string> {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  static isToken(value: unknown): value is string {
    return typeof value === 'string' && TOKEN_RE.test(value);
  }

  static isHash(value: unknown): value is string {
    return typeof value === 'string' && HASH_RE.test(value);
  }
}
