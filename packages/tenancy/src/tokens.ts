// TOKENS AND CODES as the platform makes them: what a token says about itself (`mst_`), how long
// it lives, how only its hash is kept, the code a person reads to approve a sign-in. Pure, over the
// access registry's port — so the platform's Worker and a project's own code (the cabinet's palette)
// make tokens one way.
import type { IAccessRegistry, IAccessToken } from './access';
import type { IUserRef } from './model';

/** a token says what it is: a platform token of mosetta, never confused with a provider's key */
export const TOKEN_PREFIX = 'mst_';
/** how long a token lives unless its owner says otherwise */
export const TOKEN_DAYS = 90;
export const MAX_TOKEN_DAYS = 365;

/** letters a person reads without doubt: no vowels (no words), no look-alikes */
const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';

const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** 32 random bytes, readable in a header and a file */
export function newSecret(prefix = ''): string {
  return `${prefix}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `BCDF-GHJK`: eight letters of twenty, drawn without bias */
export function newUserCode(): string {
  const letters: string[] = [];
  while (letters.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      // 240 is the largest multiple of 20 below 256: bytes above it would favour the first letters
      if (byte < 240 && letters.length < 8) letters.push(CODE_LETTERS[byte % CODE_LETTERS.length]);
    }
  }
  return `${letters.slice(0, 4).join('')}-${letters.slice(4).join('')}`;
}

export const USER_CODE_RE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;

/** a label as it is kept: one line, trimmed, at most 80 characters; empty — the default */
export function labelOf(value: unknown, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80) : '';
  return text || fallback;
}

const daysFrom = (now: Date, days: number): string => new Date(now.getTime() + days * 86_400_000).toISOString();

/** a new token of the person's: the token itself (shown once) and what is kept of it */
export async function issueToken(access: IAccessRegistry, user: IUserRef, label: string, now = new Date(), days = TOKEN_DAYS): Promise<{ token: string; record: IAccessToken }> {
  const lifetime = Math.min(Math.max(1, Math.floor(days)), MAX_TOKEN_DAYS);
  const token = newSecret(TOKEN_PREFIX);
  const record = await access.createToken({ user, label, hash: await sha256Hex(token), expiresAt: daysFrom(now, lifetime) });
  return { token, record };
}
