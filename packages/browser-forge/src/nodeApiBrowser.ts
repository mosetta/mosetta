/**
 * Browser-pure replacement for the narrow Node standard library surface used by `@mosetta/build`:
 * - POSIX `path` string math (no I/O)
 * - Synchronous pure-JS `sha1` and `sha256` hashes
 * - Static list of Node builtin module names
 */
import { bytesToBase64, bytesToHex, crypto } from './browserCrypto';
import type { IBrowserCrypto, IBrowserHash } from './browserCrypto';
import { path } from './browserPath';
import type { IBrowserParsedPath, IBrowserPath } from './browserPath';

export { bytesToBase64, bytesToHex, crypto, path };
export type { IBrowserCrypto, IBrowserHash, IBrowserParsedPath, IBrowserPath };

export const builtinModules: readonly string[] = [
  '_http_agent', '_http_client', '_http_common', '_http_incoming', '_http_outgoing', '_http_server',
  '_stream_duplex', '_stream_passthrough', '_stream_readable', '_stream_transform', '_stream_wrap', '_stream_writable',
  '_tls_common', '_tls_wrap', 'assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process', 'cluster',
  'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises', 'domain', 'events',
  'fs', 'fs/promises', 'http', 'http2', 'https', 'inspector', 'inspector/promises', 'module', 'net', 'os',
  'path', 'path/posix', 'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline',
  'readline/promises', 'repl', 'sqlite', 'stream', 'stream/consumers', 'stream/promises', 'stream/web',
  'string_decoder', 'sys', 'test', 'timers', 'timers/promises', 'tls', 'trace_events', 'tty', 'url', 'util',
  'util/types', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
];

export default { path, crypto, builtinModules };
