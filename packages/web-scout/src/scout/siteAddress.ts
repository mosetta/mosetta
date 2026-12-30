import { Errors } from '@mosetta/core';
import { ScoutError } from '../errors';

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const HTTP_SCHEME_RE = /^https?:\/\//i;

/**
 * Matches private, loopback, link-local, RFC1918 (10/8, 172.16/12, 192.168/16),
 * CGNAT (100.64/10), unspecified (0/8), multicast/reserved (224/4+), IPv6 literals,
 * and local-only/special-use DNS suffixes blocked for SSRF protection.
 */
const PRIVATE_HOST_RE
  = /^(localhost|127\.|10\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|22[4-9]\.|2[34]\d\.|25[0-5]\.|\[|0\.)|\.(local|internal|localhost|localdomain|arpa)$/i;

function validatePublicUrl(url: URL, raw: string): URL {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw ScoutError.invalidAddress(raw);
  }
  if (url.username || url.password) {
    throw ScoutError.invalidAddress(raw);
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || PRIVATE_HOST_RE.test(host) || !host.includes('.')) {
    throw ScoutError.nonPublicAddress(url.hostname);
  }
  return url;
}

/** Validates and normalizes user-typed site addresses with SSRF protection. */
export class SiteAddressValidator {
  /** Normalizes a bare host to HTTPS and enforces public HTTP(S) hosts only. */
  static parse(typed: string): URL {
    const trimmed = typed.trim();
    if (!trimmed) throw ScoutError.invalidAddress(typed);

    let url: URL;
    try {
      url = new URL(SCHEME_RE.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch (caught) {
      throw ScoutError.invalidAddress(typed, Errors.toError(caught));
    }

    return validatePublicUrl(url, typed);
  }

  /** Requires an explicit `http://` or `https://` URL and enforces public hosts only. */
  static parseHttpUrl(raw: string): URL {
    const trimmed = raw.trim();
    if (!HTTP_SCHEME_RE.test(trimmed)) throw ScoutError.invalidAddress(raw);
    return SiteAddressValidator.parse(trimmed);
  }

  /** Safely resolves a potentially relative reference against a base URL. */
  static tryResolve(href: string, base: URL): URL | null {
    try {
      return new URL(href, base);
    } catch {
      // fallback: unparseable relative/absolute href is ignored
      return null;
    }
  }
}
