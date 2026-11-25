import { isBuiltin } from 'node:module';

export type TIntersectionLimitCode
  = | 'DISALLOWED_IMPORT'
    | 'DISALLOWED_PROCESS_ENV'
    | 'DISALLOWED_RUNTIME_WASM'
    | 'CPU_LIMIT_EXCEEDED'
    | 'WALL_TIMEOUT'
    | 'SUBREQUEST_LIMIT_EXCEEDED'
    | 'MEMORY_LIMIT_EXCEEDED'
    | 'BLOCKED_INTERNAL_FETCH';

export interface IIntersectionLimits {
  readonly maxMemoryMb: number;
  readonly maxCpuMs: number;
  readonly maxWallMs: number;
  readonly maxSubrequests: number;
  readonly allowedNodeBuiltins: readonly string[];
  readonly allowedFetchOrigins: readonly string[];
  readonly enforceSsrf: boolean;
  readonly enforceProcessEnv: boolean;
}

export const DEFAULT_ALLOWED_NODE_BUILTINS: readonly string[] = Object.freeze([
  'node:crypto',
  'node:buffer',
  'node:path',
  'node:events',
  'node:stream',
  'node:util',
  'node:string_decoder',
  'node:url',
  'node:assert',
]);

export const DISALLOWED_BARE_NODE_BUILTINS: readonly string[] = Object.freeze([
  'assert',
  'assert/strict',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'dns/promises',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'inspector/promises',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'readline/promises',
  'repl',
  'sea',
  'sqlite',
  'stream',
  'stream/consumers',
  'stream/promises',
  'stream/web',
  'string_decoder',
  'sys',
  'test',
  'timers',
  'timers/promises',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'util/types',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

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

export const DEFAULT_INTERSECTION_LIMITS: IIntersectionLimits = Object.freeze({
  maxMemoryMb: 128,
  maxCpuMs: 50,
  maxWallMs: 30_000,
  maxSubrequests: 50,
  allowedNodeBuiltins: DEFAULT_ALLOWED_NODE_BUILTINS,
  allowedFetchOrigins: Object.freeze([]),
  enforceSsrf: true,
  enforceProcessEnv: true,
});

/**
 * Error raised when a dev-runtime isolate violates a strict Cloudflare Workers ∩ VPS
 * (`supabase/edge-runtime`) intersection limit.
 */
export class IntersectionLimitError extends Error {
  readonly code: TIntersectionLimitCode;

  readonly status: number;

  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: TIntersectionLimitCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'IntersectionLimitError';
    this.code = code;
    this.status = code === 'WALL_TIMEOUT' ? 504 : 500;
    this.details = details;
  }
}

const LIMIT_GUIDANCE: Readonly<Record<TIntersectionLimitCode, string>> = Object.freeze({
  DISALLOWED_IMPORT:
    'Allowed Node built-ins under Cloudflare Workers ∩ VPS are strictly node:crypto, node:buffer, node:path, node:events, node:stream, node:util, node:string_decoder, node:url, node:assert. Replace filesystem/process/network/bare Node or cloudflare:* imports with Web Standard APIs or Mosetta ports (DATABASE_TOKEN, SECRETS_TOKEN, @mosetta/stores, fetch).',
  DISALLOWED_PROCESS_ENV:
    'process.env is unavailable in portable isolates. Inject SECRETS_TOKEN (@DiInject(SECRETS_TOKEN)) and store dev values in .mosetta/secrets.json (or production values via `mosetta secret put`).',
  DISALLOWED_RUNTIME_WASM:
    'Runtime WebAssembly.compile / new WebAssembly.Module from dynamic bytes is blocked on Cloudflare Workers. Bundle precompiled .wasm modules statically.',
  CPU_LIMIT_EXCEEDED:
    'Execution exceeded the 50 ms CPU budget per request. Reduce synchronous work on the hot path or paginate/cache results.',
  WALL_TIMEOUT:
    'Request exceeded the 30 s wall-clock timeout. Add AbortSignal.timeout(...) to upstream calls and avoid unbounded waits.',
  SUBREQUEST_LIMIT_EXCEEDED:
    'Exceeded 50 outbound fetch() subrequests per request. Batch upstream requests or use SQL batch().',
  MEMORY_LIMIT_EXCEEDED:
    'Isolate exceeded the 128 MB heap limit. Stream large responses instead of buffering them in memory.',
  BLOCKED_INTERNAL_FETCH:
    'Outbound fetch() to loopback, private RFC 1918, cloud metadata (169.254.169.254), or .internal/.local hosts is blocked by the SSRF guard. Use public HTTPS URLs or declared Mosetta service bindings.',
});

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

export function resolveIntersectionLimits(
  overrides?: Partial<IIntersectionLimits>,
): IIntersectionLimits {
  const allowedFetchOrigins: string[] = [];
  for (const raw of overrides?.allowedFetchOrigins ?? DEFAULT_INTERSECTION_LIMITS.allowedFetchOrigins) {
    try {
      const origin = new URL(raw).origin;
      if (!allowedFetchOrigins.includes(origin)) allowedFetchOrigins.push(origin);
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return {
    maxMemoryMb: Math.max(16, overrides?.maxMemoryMb ?? DEFAULT_INTERSECTION_LIMITS.maxMemoryMb),
    maxCpuMs: Math.max(1, overrides?.maxCpuMs ?? DEFAULT_INTERSECTION_LIMITS.maxCpuMs),
    maxWallMs: Math.max(10, overrides?.maxWallMs ?? DEFAULT_INTERSECTION_LIMITS.maxWallMs),
    maxSubrequests: Math.max(0, overrides?.maxSubrequests ?? DEFAULT_INTERSECTION_LIMITS.maxSubrequests),
    allowedNodeBuiltins: overrides?.allowedNodeBuiltins ?? DEFAULT_INTERSECTION_LIMITS.allowedNodeBuiltins,
    allowedFetchOrigins,
    enforceSsrf: overrides?.enforceSsrf ?? DEFAULT_INTERSECTION_LIMITS.enforceSsrf,
    enforceProcessEnv: overrides?.enforceProcessEnv ?? DEFAULT_INTERSECTION_LIMITS.enforceProcessEnv,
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
  if (a === 192 && b === 168) return true;
  return false;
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
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  if (allowedOrigins && allowedOrigins.has(url.origin)) return false;

  const rawHost = url.hostname.toLowerCase();
  if (!rawHost) return true;

  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const ipv6 = rawHost.slice(1, -1);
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
    if (/^(?:0+:)*0*(?::0*)?[01]$/.test(ipv6)) return true;
    return false;
  }

  const host = rawHost.replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (
    host.endsWith('.internal')
    || host.endsWith('.local')
    || host.endsWith('.docker.internal')
  ) {
    return true;
  }
  if (!host.includes('.')) return true;

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    return isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]));
  }
  return false;
}
