// SEALING a secret's value under the host's ROOT KEY (envelope encryption, one key for now):
// AES-GCM with a fresh 96-bit IV per value, and the value's place (project, scope, name) as
// additional data — a sealed value moved to another project, scope or name does not open. A
// tampered one fails loudly, never "opens" into something else.
//
// The seam is `ISealer`, not "give me the key bytes": a key service that never lets its key out
// (KMS) seals and opens behind the same two calls. The key here comes from a provider the host
// names (secretsKeyOf: Cloudflare Secrets Store on the platform, a secret of the host's own on an
// installation of its own); it is imported once, not extractable.
import { Errors } from '@mosetta/core';
import { SealingKeyError, ServerProtocolError } from '../errors';

export { SealingKeyError };

export interface ISealer {
  /** the value sealed for its place: `v1.<iv>.<ciphertext>`, base64url */
  seal(plain: string, place: string): Promise<string>;
  /** the value back — or a throw: another key, another place, or tampered */
  open(sealed: string, place: string): Promise<string>;
}

/** where a value is kept, as its seal names it */
export const sealPlace = (projectId: string, scope: string, name: string): string => `mosetta-secret/v1\n${projectId}\n${scope}\n${name}`;

const SEALED_RE = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * The sealer over a root key given as base64 of 32 random bytes (`openssl rand -base64 32`). The
 * key is asked for and imported once — the PROMISE is kept, so a cold start's concurrent requests
 * share one import. A key that is not 32 bytes is refused, never padded.
 */
export function aesGcmSealer(keyMaterial: () => Promise<string>): ISealer {
  let key: Promise<CryptoKey> | null = null;
  const keyOf = (): Promise<CryptoKey> => {
    key ??= (async () => {
      let raw: Uint8Array<ArrayBuffer>;
      try {
        raw = fromBase64((await keyMaterial()).trim());
      } catch (caught) {
        const error = Errors.toError(caught);
        throw new SealingKeyError(`the root key cannot be read (${error.message})`, error);
      }
      if (raw.byteLength !== 32) throw new SealingKeyError(`the root key is ${raw.byteLength} bytes — 32 random bytes in base64 are expected`);
      return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    })();
    // a failed import is not kept: the next call asks again (the binding may come back)
    key.catch(() => {
      key = null;
    });
    return key;
  };
  const encoder = new TextEncoder();
  return {
    async seal(plain, place) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(place) }, await keyOf(), encoder.encode(plain));
      return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`;
    },
    async open(sealed, place) {
      const parts = SEALED_RE.exec(sealed);
      if (!parts) {
        throw new ServerProtocolError({
          appErrorType: 'INVALID_SEALED_VALUE',
          message: 'not a sealed value',
          status: 400,
        });
      }
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(parts[1]), additionalData: encoder.encode(place) }, await keyOf(), fromBase64(parts[2]));
      return new TextDecoder().decode(plain);
    },
  };
}
