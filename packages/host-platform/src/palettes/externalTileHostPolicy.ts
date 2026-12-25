import { Errors } from '@mosetta/core';
import { parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';

export interface IExternalTileHostUrlOptions {
  /** Allow `http://` and loopback hosts (strictly for local dev / unit tests). */
  readonly allowInsecure?: boolean;
}

export type TExternalTileHostUrlResult
  = | { readonly ok: true; readonly url: string }
    | { readonly ok: false; readonly message: string };

export type TCatalogProbeResult
  = | { readonly ok: true; readonly tileCount: number }
    | { readonly ok: false; readonly message: string };

const PRIVATE_IPV4_RE = /^(0\.|10\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;
const PRIVATE_IPV6_RE = /^(fe[89ab][0-9a-f]:|f[cd][0-9a-f]{2}:|64:ff9b:|::ffff:)/;
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.docker.internal'];
const PROBE_TIMEOUT_MS = 6_000;
const MAX_PROBE_BYTES = 2 * 1024 * 1024;

function isPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!lower || lower === 'localhost' || lower === '::' || lower === '::1') return true;
  if (BLOCKED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (lower.includes(':')) return PRIVATE_IPV6_RE.test(lower);
  if (!lower.includes('.')) return true;
  return PRIVATE_IPV4_RE.test(lower);
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Validates, normalizes, and probes external HTTPS tile host URLs against SSRF targets.
 */
export class ExternalTileHostPolicy {
  /** Validates and normalizes an external tile host base URL (always ending with `/`). */
  static normalizeUrl(raw: string, options: IExternalTileHostUrlOptions = {}): TExternalTileHostUrlResult {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, message: 'Tile host URL is required' };
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      // fallback: malformed URL rejected cleanly
      return { ok: false, message: 'Enter a valid https:// URL for the tile host' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, message: 'Tile host URL must not contain embedded credentials' };
    }
    const allowedProtocol = parsed.protocol === 'https:' || (options.allowInsecure === true && parsed.protocol === 'http:');
    if (!allowedProtocol) {
      return { ok: false, message: 'External tile host URL must use https://' };
    }
    if (!options.allowInsecure && isPrivateHost(parsed.hostname)) {
      return { ok: false, message: 'Private, loopback, and local network addresses are not allowed' };
    }
    parsed.search = '';
    parsed.hash = '';
    if (parsed.pathname.endsWith(`/${STORE_INDEX_KEY}`)) {
      parsed.pathname = parsed.pathname.slice(0, -STORE_INDEX_KEY.length);
    }
    if (!parsed.pathname.endsWith('/')) {
      parsed.pathname = `${parsed.pathname}/`;
    }
    return { ok: true, url: parsed.toString() };
  }

  /** Probes `<baseUrl>index.json` to confirm it serves a valid Mosetta three-tier store index. */
  static async probeCatalog(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<TCatalogProbeResult> {
    const indexUrl = `${baseUrl}${STORE_INDEX_KEY}`;
    let response: Response;
    try {
      response = await fetchImpl(indexUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
    } catch (caught) {
      // fallback: network, DNS, or timeout failure reported cleanly
      return { ok: false, message: `Could not reach ${indexUrl}: ${Errors.toError(caught).message}` };
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      return { ok: false, message: `${indexUrl} returned redirect HTTP ${response.status}; redirects are not allowed` };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, message: `${indexUrl} returned HTTP ${response.status}` };
    }
    let bytes: Uint8Array | null;
    try {
      bytes = await readBoundedBytes(response, MAX_PROBE_BYTES);
    } catch (caught) {
      // fallback: stream read failure or timeout reported cleanly
      return { ok: false, message: `Could not read ${indexUrl}: ${Errors.toError(caught).message}` };
    }
    if (bytes === null) {
      return { ok: false, message: `${indexUrl} exceeds the catalog index size limit` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch {
      // fallback: invalid UTF-8 or JSON response from remote tile host
      return { ok: false, message: `${indexUrl} is not valid JSON` };
    }
    const index = parseStoreIndex(parsed);
    if (!index) {
      return { ok: false, message: `${indexUrl} must be a valid Mosetta store index (version: 1)` };
    }
    return { ok: true, tileCount: Object.keys(index.palettes).length };
  }
}
