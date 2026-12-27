import { Errors } from '@mosetta/core';
import { BackupCryptoError } from './errors';

const ENVELOPE_VERSION = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const HKDF_INFO = new TextEncoder().encode('mosetta-backup-envelope-v1');
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

export interface IEncryptedEnvelopeJson {
  readonly v: 1;
  readonly alg: 'AES-256-GCM';
  readonly kdf: 'HKDF-SHA256';
  readonly salt: string;
  readonly iv: string;
  readonly ct: string;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  let binary: string;
  try {
    binary = atob(b64);
  } catch (caught) {
    throw new BackupCryptoError('Invalid base64 in encrypted backup envelope', {
      parentError: Errors.toError(caught),
    });
  }
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

async function deriveAesKey(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const trimmed = passphrase.trim();
  if (trimmed.length < 16) {
    throw new BackupCryptoError('BACKUP_ENCRYPTION_KEY must be at least 16 characters long');
  }
  const baseKey = await crypto.subtle.importKey(
    'raw',
    copyBytes(ENCODER.encode(trimmed)),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: copyBytes(HKDF_INFO) },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypts and decrypts sensitive backup files (such as VPS `.env` key material)
 * using Web Crypto HKDF-SHA256 + AES-256-GCM with per-file random salt and IV.
 */
export class BackupEnvelopeCrypto {
  static async encrypt(plaintext: Uint8Array | string, encryptionKey: string): Promise<Uint8Array<ArrayBuffer>> {
    const salt = new Uint8Array(new ArrayBuffer(SALT_BYTES));
    const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
    crypto.getRandomValues(salt);
    crypto.getRandomValues(iv);
    const key = await deriveAesKey(encryptionKey, salt);
    const data = typeof plaintext === 'string' ? copyBytes(ENCODER.encode(plaintext)) : copyBytes(plaintext);
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
    const envelope: IEncryptedEnvelopeJson = {
      v: ENVELOPE_VERSION,
      alg: 'AES-256-GCM',
      kdf: 'HKDF-SHA256',
      salt: toBase64(salt),
      iv: toBase64(iv),
      ct: toBase64(ciphertext),
    };
    return copyBytes(ENCODER.encode(JSON.stringify(envelope)));
  }

  static async decrypt(envelopeBytes: Uint8Array, encryptionKey: string): Promise<Uint8Array<ArrayBuffer>> {
    let raw: unknown;
    try {
      raw = JSON.parse(DECODER.decode(envelopeBytes));
    } catch (caught) {
      throw new BackupCryptoError('Encrypted backup envelope is not valid JSON', {
        parentError: Errors.toError(caught),
      });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new BackupCryptoError('Unsupported or malformed encrypted backup envelope');
    }
    const parsed = raw as Partial<IEncryptedEnvelopeJson>;
    if (
      parsed.v !== ENVELOPE_VERSION
      || parsed.alg !== 'AES-256-GCM'
      || parsed.kdf !== 'HKDF-SHA256'
      || typeof parsed.salt !== 'string'
      || typeof parsed.iv !== 'string'
      || typeof parsed.ct !== 'string'
    ) {
      throw new BackupCryptoError('Unsupported or malformed encrypted backup envelope');
    }
    const salt = fromBase64(parsed.salt);
    const iv = fromBase64(parsed.iv);
    const ct = fromBase64(parsed.ct);
    const key = await deriveAesKey(encryptionKey, salt);
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      return new Uint8Array(plain);
    } catch (caught) {
      throw new BackupCryptoError('Failed to decrypt backup envelope (wrong BACKUP_ENCRYPTION_KEY or corrupted data)', {
        parentError: Errors.toError(caught),
      });
    }
  }
}
