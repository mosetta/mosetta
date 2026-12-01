// Layer 1 dev-parity invariant (Cloudflare Workers ∩ VPS edge-runtime intersection):
// - Memory: 128 MB V8 old-generation heap cap (`maxMemoryMb: 128`).
// - CPU & wall time: 50 ms active CPU per request (measured via `eventLoopUtilization`)
//   and 30 s wall-clock timeout (`maxWallMs: 30_000`).
// - Subrequests & SSRF: at most 50 outbound `fetch()` calls per request; loopback/RFC1918/metadata blocked.
// - Runtime sandbox: no dynamic `WebAssembly.compile*` / `new WebAssembly.Module`, `process.env`
//   restricted to `NODE_ENV` only, and `cloudflare:*` / `deno:*` / bare Node (`fs`, `net`, `vm`, etc.)
//   imports forbidden; only the explicit `DEFAULT_ALLOWED_NODE_BUILTINS` `node:*` allowlist is permitted.
import { isBuiltin } from 'node:module';
import { addOriginSafely } from './devUtils';
import { IntersectionLimitError } from './errors';
import type { IIntersectionLimits, TIntersectionLimitCode } from './errors';
import {
  DEFAULT_ALLOWED_NODE_BUILTINS,
  DEFAULT_INTERSECTION_LIMITS,
  DISALLOWED_BARE_NODE_BUILTINS,
  LIMIT_GUIDANCE,
} from './limitConstants';

export {
  DEFAULT_ALLOWED_NODE_BUILTINS,
  DEFAULT_INTERSECTION_LIMITS,
  DISALLOWED_BARE_NODE_BUILTINS,
  IntersectionLimitError,
};
export type { IIntersectionLimits, TIntersectionLimitCode };

const DISALLOWED_BARE_SET: ReadonlySet<string> = new Set(DISALLOWED_BARE_NODE_BUILTINS);

const VALID_LIMIT_CODES: ReadonlySet<string> = new Set<TIntersectionLimitCode>([
  'DISALLOWED_IMPORT',
  'DISALLOWED_PROCESS_ENV',
  'DISALLOWED_RUNTIME_WASM',
  'CPU_LIMIT_EXCEEDED',
  'WALL_TIMEOUT',
  'SUBREQUEST_LIMIT_EXCEEDED',
  'MEMORY_LIMIT_EXCEEDED',
  'BLOCKED_INTERNAL_FETCH',
]);

const LIMIT_TAG_RE = /\[MOSETTA_LIMIT:([A-Z_]+)\]\s*([^\n]*)/;

/**
 * Formats an actionable, human-readable diagnostic for a Cloudflare Workers ∩ VPS
 * intersection limit violation, suitable for both terminal logs and the browser dev overlay.
 */
export function formatLimitDiagnostic(
  error: IntersectionLimitError,
  isolateName?: string,
): string {
  const header = `CF ∩ VPS runtime limit violation [${error.code}]${isolateName ? ` (${isolateName})` : ''}`;
  const guidance = LIMIT_GUIDANCE[error.code];
  return `${header}\n${error.message}\nHow to fix: ${guidance}`;
}

export function isIntersectionLimitCode(value: unknown): value is TIntersectionLimitCode {
  return typeof value === 'string' && VALID_LIMIT_CODES.has(value);
}

export function parseLimitErrorMessage(
  rawMessage: string,
): { readonly code: TIntersectionLimitCode; readonly message: string } | null {
  const match = LIMIT_TAG_RE.exec(rawMessage);
  if (!match) return null;
  const code = match[1];
  if (!isIntersectionLimitCode(code)) return null;
  const detail = match[2]?.trim() || rawMessage;
  return { code, message: detail };
}

function envMaxCpuMs(): number | undefined {
  const raw = typeof process === 'object' && process.env ? process.env.MOSETTA_DEV_MAX_CPU_MS : undefined;
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveIntersectionLimits(
  overrides?: Partial<IIntersectionLimits>,
): IIntersectionLimits {
  const defaultCpu = overrides?.maxCpuMs === undefined ? (envMaxCpuMs() ?? DEFAULT_INTERSECTION_LIMITS.maxCpuMs) : overrides.maxCpuMs;
  const merged = { ...DEFAULT_INTERSECTION_LIMITS, ...overrides, maxCpuMs: defaultCpu };
  const origins = new Set<string>();
  for (const raw of merged.allowedFetchOrigins) {
    addOriginSafely(origins, raw);
  }
  return {
    maxMemoryMb: Math.max(16, merged.maxMemoryMb),
    maxCpuMs: Math.max(1, merged.maxCpuMs),
    maxWallMs: Math.max(10, merged.maxWallMs),
    maxSubrequests: Math.max(0, merged.maxSubrequests),
    allowedNodeBuiltins: merged.allowedNodeBuiltins,
    allowedFetchOrigins: [...origins],
    enforceSsrf: merged.enforceSsrf,
    enforceProcessEnv: merged.enforceProcessEnv,
  };
}

/**
 * Returns `true` when `specifier` is an explicitly allowed `node:*` built-in under the
 * Cloudflare Workers ∩ VPS intersection.
 */
export function isAllowedBuiltinImport(
  specifier: string,
  allowedNodeBuiltins: ReadonlySet<string>,
): boolean {
  return specifier.startsWith('node:') && allowedNodeBuiltins.has(specifier);
}

/**
 * Returns `true` when `specifier` is disallowed under the Cloudflare Workers ∩ VPS intersection:
 * `cloudflare:*`, `deno:*`, `bun:*`, any `node:*` outside `allowedNodeBuiltins`, bare Node built-ins,
 * or remote `http:`/`https:` URL imports. Relative (`./`, `../`) and `file://` specifiers are checked
 * against the isolate directory boundary separately.
 */
export function isDisallowedExternalImport(
  specifier: string,
  allowedNodeBuiltins: ReadonlySet<string>,
): boolean {
  if (
    specifier.startsWith('./')
    || specifier.startsWith('../')
    || specifier.startsWith('file://')
  ) {
    return false;
  }
  if (
    specifier.startsWith('cloudflare:')
    || specifier.startsWith('deno:')
    || specifier.startsWith('bun:')
    || specifier.startsWith('http://')
    || specifier.startsWith('https://')
  ) {
    return true;
  }
  if (specifier.startsWith('node:')) {
    return !allowedNodeBuiltins.has(specifier);
  }
  if (DISALLOWED_BARE_SET.has(specifier)) {
    return true;
  }
  return isBuiltin(specifier);
}

function isBlockedIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return a === 192 && b === 168;
}

function isBlockedIpv6(ipv6: string): boolean {
  if (ipv6 === '::' || ipv6 === '::1') return true;
  if (/^fe[89ab][0-9a-f]:/i.test(ipv6) || /^f[cd][0-9a-f]{2}:/i.test(ipv6)) return true;
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1], 16);
    return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff);
  }
  const mappedDot = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ipv6);
  if (mappedDot) {
    return isBlockedIpv4(Number(mappedDot[1]), Number(mappedDot[2]));
  }
  return /^(?:0+:)*0*(?::0*)?[01]$/.test(ipv6);
}

function isBlockedHostname(host: string): boolean {
  if (!host || !host.includes('.')) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (
    host.endsWith('.internal')
    || host.endsWith('.local')
    || host.endsWith('.docker.internal')
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return ipv4 ? isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2])) : false;
}

/**
 * Returns `true` when `rawUrl` targets a non-HTTP(S) scheme, loopback, RFC 1918 private network,
 * link-local / cloud metadata address, IPv6 ULA/link-local/loopback, single-label Docker service
 * hostname, or `*.internal` / `*.local` / `*.localhost` / `*.docker.internal` domain — unless its
 * parsed origin is explicitly present in `allowedOrigins`.
 */
export function isBlockedInternalUrl(
  rawUrl: string,
  allowedOrigins?: ReadonlySet<string>,
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    // safe: malformed URLs are blocked by the SSRF guard.
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  if (allowedOrigins && allowedOrigins.has(url.origin)) return false;

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost) return true;
  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    return isBlockedIpv6(rawHost.slice(1, -1));
  }
  return isBlockedHostname(rawHost.replace(/\.+$/, ''));
}
