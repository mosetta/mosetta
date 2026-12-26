// Pure redirect target sanitization and project-level allowed redirect origin matching.
// Shared across Layer 2 runtime/SSR (`@mosetta/runtime`, `@mosetta/server`) and Layer 3
// persistence/API (`@mosetta/tenancy`, `@mosetta/host-platform`).

export type TRedirectStatus = 301 | 302 | 303 | 307 | 308;

export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export interface IRedirectPolicyContext {
  readonly requestOrigin: string;
  readonly canonicalOrigin?: string | null;
  readonly authOrigin?: string | null;
  readonly allowedOrigins?: readonly string[];
  readonly allowLocalhost?: boolean;
}

export type TRedirectDecision
  = | { readonly allowed: true; readonly location: string; readonly sameOrigin: boolean }
    | { readonly allowed: false; readonly reason: string };

const MAX_LOCATION_LENGTH = 4096;
const MAX_RULE_LENGTH = 253;
const MAX_ALLOWED_ORIGINS = 64;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const TLD_LABEL_RE = /^[a-z]{2,63}$/;
const PORT_RE = /^:\d{1,5}$/;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isValidPort(port: string): boolean {
  if (!port) return true;
  if (!PORT_RE.test(port)) return false;
  const num = Number(port.slice(1));
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

function isValidBaseDomain(host: string): boolean {
  if (!host || host.length > 253 || host.includes('*')) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => DOMAIN_LABEL_RE.test(label))) return false;
  return TLD_LABEL_RE.test(labels[labels.length - 1]);
}

function splitHostAndPort(authority: string): { readonly host: string; readonly port: string } | null {
  const colon = authority.lastIndexOf(':');
  if (colon === -1) return { host: authority, port: '' };
  const host = authority.slice(0, colon);
  const port = authority.slice(colon);
  return isValidPort(port) ? { host, port } : null;
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    // safe: invalid configured origin is ignored (fail-closed)
    return null;
  }
}

function normalizeWildcardRule(trimmed: string): string | null {
  const rest = trimmed.slice('https://*.'.length);
  if (!rest || /[/?#@\\]/.test(rest)) return null;
  const parts = splitHostAndPort(rest);
  if (!parts || !isValidBaseDomain(parts.host)) return null;
  const defaultPort = parts.port === ':443' ? '' : parts.port;
  return `https://*.${parts.host}${defaultPort}`;
}

function normalizeExactRule(trimmed: string): string | null {
  if (trimmed.includes('*')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // safe: malformed origin rule rejected
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash || (parsed.pathname !== '' && parsed.pathname !== '/')) return null;
  // Reject trailing slash or extra syntax beyond exact origin
  if (trimmed.endsWith('/')) return null;
  const host = parsed.hostname.toLowerCase();
  if (!isValidBaseDomain(host)) return null;
  return parsed.origin.toLowerCase();
}

function checkRelativeLocation(location: string, requestOrigin: string): TRedirectDecision {
  if (location.startsWith('//') || location.startsWith('/\\')) {
    return { allowed: false, reason: 'PROTOCOL_RELATIVE' };
  }
  const base = normalizeOrigin(requestOrigin);
  if (!base) return { allowed: false, reason: 'INVALID_REQUEST_ORIGIN' };
  try {
    const resolved = new URL(location, base);
    if (resolved.origin.toLowerCase() !== base) {
      return { allowed: false, reason: 'ORIGIN_ESCAPE' };
    }
    return { allowed: true, location, sameOrigin: true };
  } catch {
    // safe: malformed relative URL rejected
    return { allowed: false, reason: 'INVALID_URL' };
  }
}

/** Pure fail-closed redirect URL sanitizer and HTTPS origin/wildcard allowlist evaluator. */
export class RedirectPolicy {
  private static evaluateAbsoluteUrl(parsed: URL, ctx: IRedirectPolicyContext): TRedirectDecision {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { allowed: false, reason: 'DISALLOWED_SCHEME' };
    }
    if (parsed.username || parsed.password) {
      return { allowed: false, reason: 'CREDENTIALS_IN_URL' };
    }
    const targetOrigin = parsed.origin.toLowerCase();
    const reqOrigin = normalizeOrigin(ctx.requestOrigin);
    if (reqOrigin && targetOrigin === reqOrigin) {
      return { allowed: true, location: parsed.toString(), sameOrigin: true };
    }
    const implicitAllowed = (
      (ctx.allowLocalhost && RedirectPolicy.isLocalhostOrigin(parsed))
      || targetOrigin === normalizeOrigin(ctx.canonicalOrigin)
      || targetOrigin === normalizeOrigin(ctx.authOrigin)
    );
    if (implicitAllowed) return { allowed: true, location: parsed.toString(), sameOrigin: false };
    if (parsed.protocol === 'https:' && ctx.allowedOrigins?.some((rule) => RedirectPolicy.matchesAllowedOriginRule(targetOrigin, rule))) {
      return { allowed: true, location: parsed.toString(), sameOrigin: false };
    }
    return { allowed: false, reason: 'ORIGIN_NOT_ALLOWED' };
  }

  /** True when `status` is a permitted HTTP redirect status code (`301|302|303|307|308`). */
  static isValidStatus(status: unknown): status is TRedirectStatus {
    return typeof status === 'number' && REDIRECT_STATUSES.has(status);
  }

  /** Normalizes a redirect status code, defaulting any invalid or omitted value to `302`. */
  static normalizeStatus(status: unknown): TRedirectStatus {
    return RedirectPolicy.isValidStatus(status) ? status : 302;
  }

  /** True for local development origins (`http(s)://localhost`, `127.0.0.1`, `[::1]`). */
  static isLocalhostOrigin(originOrUrl: string | URL): boolean {
    try {
      const parsed = originOrUrl instanceof URL ? originOrUrl : new URL(originOrUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      return LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
    } catch {
      // safe: malformed URL is never treated as localhost
      return false;
    }
  }

  /**
   * Validates and normalizes one project `allowedRedirectOrigins` entry:
   * - exact HTTPS origin (`https://login.mycompany.com`, optional `:port`)
   * - safe HTTPS wildcard subdomain (`https://*.clerk.accounts.dev`, >=2 base domain labels)
   * Rejects `http://`, wildcards on TLDs (`https://*.com`), paths, queries, credentials, and control chars.
   */
  static normalizeAllowedOriginRule(raw: unknown): string | null {
    if (typeof raw !== 'string' || hasControlChar(raw)) return null;
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed.length > MAX_RULE_LENGTH || /\s/.test(trimmed)) return null;
    if (!trimmed.startsWith('https://')) return null;
    if (trimmed.startsWith('https://*.')) return normalizeWildcardRule(trimmed);
    return normalizeExactRule(trimmed);
  }

  /** Validates, deduplicates, and sorts a list of allowed redirect origin rules; returns `null` if any entry is invalid. */
  static normalizeAllowedOrigins(entries: readonly unknown[]): string[] | null {
    if (!Array.isArray(entries) || entries.length > MAX_ALLOWED_ORIGINS) return null;
    const normalized: string[] = [];
    for (const entry of entries) {
      const valid = RedirectPolicy.normalizeAllowedOriginRule(entry);
      if (!valid) return null;
      normalized.push(valid);
    }
    return [...new Set(normalized)].sort();
  }

  /** True when an absolute HTTPS `targetOrigin` matches a normalized exact or `https://*.domain` rule. */
  static matchesAllowedOriginRule(targetOrigin: string, rawRule: string): boolean {
    const rule = RedirectPolicy.normalizeAllowedOriginRule(rawRule);
    if (!rule) return false;
    let target: URL;
    try {
      target = new URL(targetOrigin);
    } catch {
      // safe: invalid target origin cannot match any rule
      return false;
    }
    if (target.protocol !== 'https:') return false;
    if (!rule.startsWith('https://*.')) {
      return target.origin.toLowerCase() === rule;
    }
    const parts = splitHostAndPort(rule.slice('https://*.'.length));
    if (!parts) return false;
    const rulePort = parts.port ? parts.port.slice(1) : '';
    if (target.port !== rulePort) return false;
    const targetHost = target.hostname.toLowerCase();
    const suffix = `.${parts.host}`;
    return targetHost.length > suffix.length && targetHost.endsWith(suffix);
  }

  /**
   * Evaluates whether a redirect `rawLocation` is permitted under `ctx` (fail-closed).
   * Always blocks dangerous schemes, protocol-relative URLs, control chars, credentials, and unknown origins.
   */
  static evaluate(rawLocation: unknown, ctx: IRedirectPolicyContext): TRedirectDecision {
    if (typeof rawLocation !== 'string' || !rawLocation || rawLocation.length > MAX_LOCATION_LENGTH) {
      return { allowed: false, reason: 'INVALID_LOCATION' };
    }
    if (hasControlChar(rawLocation)) return { allowed: false, reason: 'CONTROL_CHARACTERS' };
    const location = rawLocation.trim();
    if (!location) return { allowed: false, reason: 'EMPTY_LOCATION' };
    if (location.startsWith('/')) return checkRelativeLocation(location, ctx.requestOrigin);
    if (location.startsWith('\\')) return { allowed: false, reason: 'INVALID_URL' };
    try {
      return RedirectPolicy.evaluateAbsoluteUrl(new URL(location), ctx);
    } catch {
      // safe: unparseable redirect location rejected
      return { allowed: false, reason: 'INVALID_URL' };
    }
  }
}
