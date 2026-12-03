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

const PRIVATE_IPV4_RE = /^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.docker.internal'];

function isPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower || lower === 'localhost' || lower === '::' || lower === '::1') return true;
  if (BLOCKED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (lower.includes(':')) {
    return lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('::ffff:');
  }
  if (!lower.includes('.')) return true;
  return PRIVATE_IPV4_RE.test(lower);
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
      });
    } catch (caught) {
      return { ok: false, message: `Could not reach ${indexUrl}: ${Errors.toError(caught).message}` };
    }
    if (!response.ok) {
      return { ok: false, message: `${indexUrl} returned HTTP ${response.status}` };
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      // fallback: invalid JSON response from remote tile host
      return { ok: false, message: `${indexUrl} is not valid JSON` };
    }
    const index = parseStoreIndex(parsed);
    if (!index) {
      return { ok: false, message: `${indexUrl} must be a valid Mosetta store index (version: 1)` };
    }
    return { ok: true, tileCount: Object.keys(index.palettes).length };
  }
}
