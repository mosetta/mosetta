import { GENERATION_PATH, ICON_PATH } from '@mosetta/content/paths';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const HEX_64_RE = /^[a-f0-9]{64}$/;
const ICON_DATA_KEY_RE = /^icons\/[a-f0-9]{12}\.json$/;

export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes);
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function quotedSha256(value: string): Promise<string> {
  return `"${await sha256Hex(value)}"`;
}

export function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index++) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function isHex64(value: string): boolean {
  return HEX_64_RE.test(value);
}

export function isIconObjectKey(key: string): boolean {
  return key === ICON_PATH || key === GENERATION_PATH || ICON_DATA_KEY_RE.test(key);
}

export function noStoreJson(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

export async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onExceed: () => Error,
): Promise<Uint8Array> {
  const reader = stream?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw onExceed();
      }
      chunks.push(next.value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
