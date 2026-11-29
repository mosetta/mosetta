// Shared utility helpers across local dev-runtime modules (hashing, JSON responses, streams, origins).
import { GENERATION_PATH, ICON_PATH } from '@mosetta/content/paths';

const TEXT_ENCODER = new TextEncoder();
const ICON_DATA_RE = /^icons\/[a-f0-9]{12}\.json$/;

/** Computes a lowercase hex SHA-256 digest of a UTF-8 string. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(value));
  return [...new Uint8Array(digest)]
    .map((one) => one.toString(16).padStart(2, '0'))
    .join('');
}

/** Builds a JSON response with `Cache-Control: no-store`. */
export function noStoreJson(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store' },
  });
}

/** Returns true when `key` belongs to the fixed managed-local site icon storage namespace. */
export function isIconStorageKey(key: string): boolean {
  return key === ICON_PATH || key === GENERATION_PATH || ICON_DATA_RE.test(key);
}

/** Extracts the value of a cookie if and only if it appears once in the `Cookie` header. */
export function extractSingleCookie(request: Request, cookieName: string): string | null {
  const prefix = `${cookieName}=`;
  const values = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((one) => one.trim())
    .filter((one) => one.startsWith(prefix));
  return values.length === 1 ? values[0].slice(prefix.length) : null;
}

/** Parses `raw` as a URL and adds its origin to `target`, ignoring malformed inputs. */
export function addOriginSafely(target: Set<string>, raw: string | undefined): void {
  if (!raw) return;
  try {
    target.add(new URL(raw).origin);
  } catch {
    // safe: ignore malformed optional origin strings from user/env config.
  }
}

/** Constant-time string comparison for bootstrap secrets. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return difference === 0;
}

/** Reads a stream up to `maxBytes`; returns `null` (and cancels the reader) if exceeded. */
export async function readBoundedStream(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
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

/** Resolves after `ms` milliseconds, or immediately when `signal` aborts. */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
