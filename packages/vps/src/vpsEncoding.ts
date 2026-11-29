/** Encodes a byte slice to standard base64 in chunked blocks safe for large buffers. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Decodes a standard base64 string into a `Uint8Array`. */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Encodes a byte slice to unpadded RFC 4648 base64url. */
export function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** Encodes a JSON-serializable value into unpadded UTF-8 base64url. */
export function encodeJsonBase64Url(value: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/** Converts bytes to lowercase hexadecimal characters. */
export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Generates a cryptographically random base64url token of `byteLength` bytes. */
export function randomToken(byteLength = 32): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

/** Computes a 32-hex-character SHA-256 prefix for deterministic isolate directory names. */
export async function hashName(name: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(name));
  return bytesToHex(new Uint8Array(digest)).slice(0, 32);
}

/** Encodes binary buffers inside RPC payloads into JSON-safe `{ __mosetta_vps_b64__ }` wrappers. */
export function encodeRpcValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __mosetta_vps_b64__: bytesToBase64(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { __mosetta_vps_b64__: bytesToBase64(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      __mosetta_vps_b64__: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
    };
  }
  if (Array.isArray(value)) {
    return value.map(encodeRpcValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = encodeRpcValue(entry);
    }
    return out;
  }
  return value;
}

/** Restores `{ __mosetta_vps_b64__ }` wrappers in JSON RPC payloads back to `Uint8Array`. */
export function decodeRpcValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeRpcValue);
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (Object.keys(rec).length === 1 && typeof rec.__mosetta_vps_b64__ === 'string') {
      return base64ToBytes(rec.__mosetta_vps_b64__);
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(rec)) {
      out[key] = decodeRpcValue(entry);
    }
    return out;
  }
  return value;
}
