import { Errors } from '@mosetta/core';
import { ScoutError } from '../errors';

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Matches private, loopback, link-local, RFC1918 (10/8, 172.16/12, 192.168/16),
 * unspecified, IPv6 literal, and local-only hostnames blocked for SSRF protection.
 */
const PRIVATE_HOST_RE
  = /^(localhost\.?|127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|\[|0\.)|\.(local|internal|localhost)\.?$/i;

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

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw ScoutError.invalidAddress(typed);
    }

    const host = url.hostname.toLowerCase();
    if (PRIVATE_HOST_RE.test(host) || !host.includes('.')) {
      throw ScoutError.nonPublicAddress(url.hostname);
    }
    return url;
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

/** @deprecated Use `SiteAddressValidator.parse` instead. */
export function siteAddress(typed: string): URL {
  return SiteAddressValidator.parse(typed);
}
