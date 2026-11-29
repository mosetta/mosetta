// Worker isolate prelude: imports, shared state, error/limit extraction, SSRF & caller checks.

const WORKER_PRELUDE_TEMPLATE = `import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isBuiltin, registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';

const createError = (message) => globalThis.Error(message);

if (!parentPort) {
  throw createError('Isolate worker must run inside a worker_threads Worker');
}

const ISOLATE_SCHEME = 'mosetta-isolate:///';
const port = parentPort;
const limits = workerData.limits;
const allowedNodeBuiltins = new Set(limits.allowedNodeBuiltins);
const allowedOrigins = new Set(workerData.allowedOrigins);
const disallowedBareBuiltins = new Set(__DISALLOWED_BARE_JSON__);
const staticEnv = workerData.staticEnv ?? {};
const hasGlobalOutbound = Boolean(workerData.hasGlobalOutbound);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const LIMIT_TAG_RE = /\\[MOSETTA_LIMIT:([A-Z_]+)\\]\\s*([^\\n]*)/;
const VALID_LIMIT_CODES = new Set([
  'DISALLOWED_IMPORT',
  'DISALLOWED_PROCESS_ENV',
  'DISALLOWED_RUNTIME_WASM',
  'CPU_LIMIT_EXCEEDED',
  'WALL_TIMEOUT',
  'SUBREQUEST_LIMIT_EXCEEDED',
  'MEMORY_LIMIT_EXCEEDED',
  'BLOCKED_INTERNAL_FETCH',
]);

const requestStateStorage = new AsyncLocalStorage();
const activeAbortControllers = new Map();
const activeResponseReaders = new Map();
const pendingCaps = new Map();
const activeCapStreams = new Map();
let nextCapId = 1;

function makeLimitError(code, message, status = 500, details = undefined) {
  const state = requestStateStorage.getStore();
  if (state && !state.violation) {
    state.violation = { code, message, status, details };
  }
  const err = createError('[MOSETTA_LIMIT:' + code + '] ' + message);
  err.mosettaLimitCode = code;
  err.mosettaLimitStatus = status;
  if (details !== undefined) err.mosettaLimitDetails = details;
  return err;
}

function extractLimitViolation(error, state) {
  if (error && typeof error === 'object') {
    const code = error.mosettaLimitCode;
    if (typeof code === 'string' && VALID_LIMIT_CODES.has(code)) {
      const raw = error instanceof Error ? error.message : String(error);
      const parsed = LIMIT_TAG_RE.exec(raw);
      return {
        code,
        message: parsed && parsed[2] ? parsed[2].trim() : raw,
        status: typeof error.mosettaLimitStatus === 'number'
          ? error.mosettaLimitStatus
          : code === 'WALL_TIMEOUT' ? 504 : 500,
        details: error.mosettaLimitDetails,
      };
    }
  }
  const text = error instanceof Error ? error.message : String(error);
  const parsed = LIMIT_TAG_RE.exec(text);
  if (parsed && VALID_LIMIT_CODES.has(parsed[1])) {
    const code = parsed[1];
    return {
      code,
      message: parsed[2] ? parsed[2].trim() : text,
      status: code === 'WALL_TIMEOUT' ? 504 : 500,
      details: undefined,
    };
  }
  if (state && state.violation) {
    return state.violation;
  }
  return null;
}

function isBlockedIpv4(a, b) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isBlockedInternalUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  if (allowedOrigins.has(url.origin)) return false;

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
    const mappedDot = /^::ffff:(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(ipv6);
    if (mappedDot) {
      return isBlockedIpv4(Number(mappedDot[1]), Number(mappedDot[2]));
    }
    if (/^(?:0+:)*0*(?::0*)?[01]$/.test(ipv6)) return true;
    return false;
  }

  const host = rawHost.replace(/\\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.docker.internal')) return true;
  if (!host.includes('.')) return true;

  const ipv4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(host);
  if (ipv4) {
    return isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]));
  }
  return false;
}

function isNodeInternalCaller() {
  const prevPrepare = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = (_, stack) => stack;
    const holder = {};
    Error.captureStackTrace(holder, isNodeInternalCaller);
    const frames = holder.stack;
    const caller = frames && frames[1];
    if (!caller) return false;
    const file = caller.getFileName() || '';
    return file.startsWith('node:');
  } finally {
    Error.prepareStackTrace = prevPrepare;
  }
}`;

/** Renders the worker prelude section with the disallowed bare built-ins list baked in. */
export function renderIsolateWorkerPrelude(disallowedBareJson: string): string {
  return WORKER_PRELUDE_TEMPLATE.replace('__DISALLOWED_BARE_JSON__', disallowedBareJson);
}
