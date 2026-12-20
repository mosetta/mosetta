import { Buffer } from 'node:buffer';

/** Encodes a byte slice to unpadded RFC 4648 base64url. */
export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/** Encodes a JSON-serializable value into unpadded UTF-8 base64url. */
export function encodeJsonBase64Url(value: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/** Generates a cryptographically random base64url token of `byteLength` bytes. */
export function randomToken(byteLength = 32): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}
