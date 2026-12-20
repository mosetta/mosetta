import type { IIntersectionLimits, TIntersectionLimitCode } from './errors';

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

type TResource = 'maxCpuMs' | 'maxMemoryMb' | 'maxWallMs' | 'maxSubrequests';

export function limitGuidance(code: TIntersectionLimitCode, details?: Readonly<Record<string, unknown>>): string {
  const amount = (name: TResource): number => typeof details?.[name] === 'number' ? details[name] : DEFAULT_INTERSECTION_LIMITS[name];
  const guidance: Record<TIntersectionLimitCode, string> = {
    DISALLOWED_IMPORT:
      'Allowed Node built-ins under Cloudflare Workers ∩ VPS are strictly node:crypto, node:buffer, node:path, node:events, node:stream, node:util, node:string_decoder, node:url, node:assert. Replace filesystem/process/network/bare Node or cloudflare:* imports with Web Standard APIs or Mosetta ports (DATABASE_TOKEN, SECRETS_TOKEN, @mosetta/stores, fetch).',
    DISALLOWED_PROCESS_ENV:
      'process.env is unavailable in portable isolates. Inject SECRETS_TOKEN (@DiInject(SECRETS_TOKEN)) and store dev values in .mosetta/secrets.json (or production values via `mosetta secret put`).',
    DISALLOWED_RUNTIME_WASM:
      'Runtime WebAssembly.compile / new WebAssembly.Module from dynamic bytes is blocked on Cloudflare Workers. Bundle precompiled .wasm modules statically.',
    CPU_LIMIT_EXCEEDED:
      `Execution exceeded the ${amount('maxCpuMs')} ms CPU budget per request. Reduce synchronous work on the hot path or paginate/cache results.`,
    WALL_TIMEOUT:
      `Request exceeded the ${amount('maxWallMs') / 1000} s wall-clock timeout. Add AbortSignal.timeout(...) to upstream calls and avoid unbounded waits.`,
    SUBREQUEST_LIMIT_EXCEEDED:
      `Exceeded ${amount('maxSubrequests')} outbound fetch() subrequests per request. Batch upstream requests or use SQL batch().`,
    MEMORY_LIMIT_EXCEEDED:
      `Isolate exceeded the ${amount('maxMemoryMb')} MB heap limit. Stream large responses instead of buffering them in memory.`,
    BLOCKED_INTERNAL_FETCH:
      'Outbound fetch() to loopback, private RFC 1918, cloud metadata (169.254.169.254), or .internal/.local hosts is blocked by the SSRF guard. Use public HTTPS URLs or declared Mosetta service bindings.',
  };
  return guidance[code];
}
