import { parseLanguages } from '@mosetta/content/i18n';
import type { ILanguages } from '@mosetta/content/i18n';
import type { ISiteManifestConfig } from '@mosetta/content/manifest';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import { ServerProtocolError } from '../errors';

/** Ensures a non-empty URL base ends with a trailing slash. */
export function withSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

/** Ensures a possibly empty URL base ends with a trailing slash when non-empty. */
export function withOptionalSlash(url: string): string {
  return url && !url.endsWith('/') ? `${url}/` : url;
}

/** Serializes JSON safely for embedding inside an HTML `<script>` element. */
export function safeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Extracts a preview token from either the request query string or the block origin header. */
export function previewTokenFromRequest(request: Request): string | null {
  return new URL(request.url).searchParams.get('previewToken')
    ?? new URLSearchParams(request.headers.get(BLOCK_ORIGIN_HEADER) ?? '').get('preview');
}

/** Parses site languages from `manifest.config` (`string[]` or `{ languages, defaultLanguage }`). */
export function languagesOfConfig(config: ISiteManifestConfig): ILanguages {
  return Array.isArray(config.languages) ? parseLanguages(config) : parseLanguages(config.languages);
}

/** Chunked base64 encoding that avoids spreading megabyte buffers onto the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Computes a `sha256-<base64>` subresource integrity digest for UTF-8 source text. */
export async function sriOf(code: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return `sha256-${toBase64(new Uint8Array(digest))}`;
}

/** Plain-text UTF-8 HTTP response helper. */
export function textResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

/** Structured JSON `{ error }` HTTP response helper. */
export function jsonErrorResponse(status: number, error: Record<string, unknown>, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

/**
 * Reads a `Request` or `Response` body stream up to `max` bytes, aborting early before
 * buffering unbounded payloads in memory.
 */
export async function readCapped(source: Request | Response, max: number): Promise<Uint8Array> {
  const declared = Number(source.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await source.body?.cancel();
    throw new ServerProtocolError({
      appErrorType: 'PAYLOAD_TOO_LARGE',
      message: `answer of ${declared} bytes > ${max}`,
      status: 413,
    });
  }
  const reader = source.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        throw new ServerProtocolError({
          appErrorType: 'PAYLOAD_TOO_LARGE',
          message: `answer over ${max} bytes`,
          status: 413,
        });
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
