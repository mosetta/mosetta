import { Errors } from '@mosetta/core';
import { GithubError } from '../errors';

export interface IGithubApp {
  readonly appId: string;
  /** The app's private key in PKCS#8 PEM format. */
  readonly privateKey: string;
}

function encodeBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function encodeTextBase64Url(text: string): string {
  return encodeBase64Url(new TextEncoder().encode(text));
}

/** Signs short-lived RS256 GitHub App JWTs using Web Crypto. */
export class GithubAppAuth {
  /** Signs a GitHub App JWT valid for up to ten minutes (`iat = now - 60s`, `exp = now + 9m`). */
  static async signAppJwt(app: IGithubApp, now: Date = new Date()): Promise<string> {
    const pem = app.privateKey.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    let der: Uint8Array<ArrayBuffer>;
    try {
      der = Uint8Array.from(atob(pem), (char) => char.charCodeAt(0));
    } catch (caught) {
      throw GithubError.invalidKey(Errors.toError(caught));
    }

    let key: CryptoKey;
    try {
      key = await crypto.subtle.importKey(
        'pkcs8',
        der,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    } catch (caught) {
      throw GithubError.invalidKey(Errors.toError(caught));
    }

    const issuedAt = Math.floor(now.getTime() / 1000);
    const header = encodeTextBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = encodeTextBase64Url(JSON.stringify({
      iat: issuedAt - 60,
      exp: issuedAt + 9 * 60,
      iss: app.appId,
    }));
    const unsigned = `${header}.${payload}`;
    const signature = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)),
    );
    return `${unsigned}.${encodeBase64Url(signature)}`;
  }
}

/** @deprecated Use `GithubAppAuth.signAppJwt` instead. */
export function appJwt(app: IGithubApp, now: Date = new Date()): Promise<string> {
  return GithubAppAuth.signAppJwt(app, now);
}
