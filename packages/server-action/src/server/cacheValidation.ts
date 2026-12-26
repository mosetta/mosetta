// Build-time and describe-time validation for declarative `@DiServerAction` caching (`PM-0086`).
// Enforces valid TTL/SWR shapes and strictly rejects `cache.server` combined with personal auth,
// private capabilities, caller/session DI bindings, or non-read-only declarations.
import type { IDescribedAction, IServerActionCacheConfig, TActionCapability } from '../core/core';
import { ServerActionInvariantError } from '../errors';
import type { ACTION_ABOUT, IMarkedAction } from './definitions';

const PRIVATE_SERVER_CACHE_CAPABILITIES = new Set<TActionCapability>([
  'content.read',
  'content.write',
  'media.read',
  'media.write',
  'previews.share',
  'code.read',
  'code.manage',
  'repositories.read',
  'database.write',
  'actions.invoke',
  'admin.api',
  'host.outbound',
]);

const PERSONAL_INJECTED_TOKENS = new Set<string>([
  '@mosetta/server-action/caller',
  '@mosetta/server-action/personal-memory',
  '@mosetta/server-action/admin-api',
  '@mosetta/server-action/platform',
  '@mosetta/server-action/site',
]);

const CALLER_ACCESS_RE = /(?:\.\s*caller\b|\{\s*(?:[^}]*,\s*)?caller(?:\s*[:=,}]|\b))/;
const SESSION_HEADER_OR_COOKIE_RE = /['"`](?:cookie|authorization|x-mosetta-identity|x-mosetta-project-access|mosetta-session|__host-mosetta-session|mosetta-dev-session)['"`]/i;
const ACCESS_POLICY_RE = /\b(?:ProjectAccess|AccessPolicy)\b/;

interface IPlainObject {
  readonly [key: string]: unknown;
}

function isPlainObject(value: unknown): value is IPlainObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function invalidCache(actionName: string, detail: string): never {
  throw new ServerActionInvariantError(
    'INVALID_ACTION_CACHE',
    `action "${actionName}" has invalid cache declaration: ${detail}`,
    { status: 400, exposure: 'internal' },
  );
}

function unsafeServerCache(actionName: string, reason: string): never {
  throw new ServerActionInvariantError(
    'UNSAFE_SERVER_ACTION_CACHE',
    `action "${actionName}" cannot use cache.server: ${reason}. Use cache.client for personalized reads or remove auth/private capabilities for shared server caching`,
    { status: 400, exposure: 'internal' },
  );
}

function normalizeClientCache(actionName: string, raw: unknown): { readonly ttlSec: number; readonly swrSec?: number } {
  if (!isPlainObject(raw)) invalidCache(actionName, 'cache.client must be an object with { ttlSec, swrSec? }');
  for (const key of Object.keys(raw)) {
    if (key !== 'ttlSec' && key !== 'swrSec') {
      invalidCache(actionName, `unknown key "${key}" in cache.client`);
    }
  }
  if (!isPositiveFiniteNumber(raw.ttlSec)) {
    invalidCache(actionName, 'cache.client.ttlSec must be a positive finite number');
  }
  if (raw.swrSec !== undefined && !isNonNegativeFiniteNumber(raw.swrSec)) {
    invalidCache(actionName, 'cache.client.swrSec must be a non-negative finite number');
  }
  return raw.swrSec !== undefined && raw.swrSec > 0
    ? { ttlSec: raw.ttlSec, swrSec: raw.swrSec }
    : { ttlSec: raw.ttlSec };
}

function normalizeServerCache(actionName: string, raw: unknown): { readonly ttlSec: number } {
  if (!isPlainObject(raw)) invalidCache(actionName, 'cache.server must be an object with { ttlSec }');
  for (const key of Object.keys(raw)) {
    if (key !== 'ttlSec') {
      invalidCache(actionName, `unknown key "${key}" in cache.server`);
    }
  }
  if (!isPositiveFiniteNumber(raw.ttlSec)) {
    invalidCache(actionName, 'cache.server.ttlSec must be a positive finite number');
  }
  return { ttlSec: raw.ttlSec };
}

/** Validates and normalizes `about.cache` into an `IServerActionCacheConfig`, or `undefined` for `'none'`. */
export function normalizeActionCache(actionName: string, raw: unknown): IServerActionCacheConfig | undefined {
  if (raw === undefined || raw === 'none') return undefined;
  if (!isPlainObject(raw)) invalidCache(actionName, 'expected "none" or { client?: { ttlSec, swrSec? }, server?: { ttlSec } }');
  for (const key of Object.keys(raw)) {
    if (key !== 'client' && key !== 'server') {
      invalidCache(actionName, `unknown key "${key}" in cache (expected "client" and/or "server")`);
    }
  }
  const client = raw.client !== undefined ? normalizeClientCache(actionName, raw.client) : undefined;
  const server = raw.server !== undefined ? normalizeServerCache(actionName, raw.server) : undefined;
  if (!client && !server) invalidCache(actionName, 'cache object must define client and/or server');
  return {
    ...(client ? { client } : {}),
    ...(server ? { server } : {}),
  };
}

function readQuotedLiteral(source: string, start: number): { readonly chunk: string; readonly next: number } {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === quote) return { chunk: source.slice(start, i + 1), next: i + 1 };
    i += 1;
  }
  return { chunk: source.slice(start), next: source.length };
}

function skipComment(source: string, start: number): number {
  const next = source[start + 1];
  if (next === '/') {
    const end = source.indexOf('\n', start + 2);
    return end === -1 ? source.length : end;
  }
  if (next === '*') {
    const end = source.indexOf('*/', start + 2);
    return end === -1 ? source.length : end + 2;
  }
  return start;
}

/** Strips JS comments while respecting string/template literals so comments do not trigger static checks. */
export function stripJsComments(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const lit = readQuotedLiteral(source, i);
      out += lit.chunk;
      i = lit.next;
      continue;
    }
    if (ch === '/') {
      const after = skipComment(source, i);
      if (after > i) {
        i = after;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function constructorDependencyNames(service: unknown): string[] {
  const deps = (service as { __constructorDeps?: readonly unknown[] } | null)?.__constructorDeps;
  if (!Array.isArray(deps)) return [];
  const names: string[] = [];
  for (const dep of deps) {
    if (!isPlainObject(dep)) continue;
    if (typeof dep.singleTokenName === 'string') names.push(dep.singleTokenName);
    if (typeof dep.multiTokenName === 'string') names.push(dep.multiTokenName);
  }
  return names;
}

function assertNoPrivateMetadata(
  marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>,
  capabilities: readonly TActionCapability[],
  optionalCapabilities: readonly TActionCapability[],
): void {
  const { name, about } = marked;
  if (about?.permission) {
    unsafeServerCache(name, `declares permission "${about.permission.name}"`);
  }
  if (about?.readOnly === false || about?.mcp?.readOnly === false) {
    unsafeServerCache(name, 'action is marked readOnly: false');
  }
  for (const cap of [...capabilities, ...optionalCapabilities]) {
    if (PRIVATE_SERVER_CACHE_CAPABILITIES.has(cap)) {
      unsafeServerCache(name, `declares private capability "${cap}"`);
    }
  }
}

function assertNoPersonalDependencies(actionName: string, service: unknown): void {
  for (const tokenName of constructorDependencyNames(service)) {
    if (PERSONAL_INJECTED_TOKENS.has(tokenName)) {
      unsafeServerCache(actionName, `injects personal/caller-scoped DI token "${tokenName}"`);
    }
  }
}

function assertNoAuthInMethods(actionName: string, service: unknown): void {
  const prototype = (service as { prototype?: Record<string, unknown> } | null)?.prototype;
  const authorizeFn = prototype?.authorize;
  if (typeof authorizeFn === 'function') {
    const clean = stripJsComments(Function.prototype.toString.call(authorizeFn));
    if (CALLER_ACCESS_RE.test(clean)) {
      unsafeServerCache(actionName, 'authorize() inspects caller identity');
    }
    if (ACCESS_POLICY_RE.test(clean)) {
      unsafeServerCache(actionName, 'authorize() uses ProjectAccess/AccessPolicy');
    }
    if (SESSION_HEADER_OR_COOKIE_RE.test(clean)) {
      unsafeServerCache(actionName, 'authorize() reads Cookie, Authorization, or session/identity headers');
    }
  }
  const actionFn = prototype?.action;
  if (typeof actionFn === 'function') {
    const clean = stripJsComments(Function.prototype.toString.call(actionFn));
    if (SESSION_HEADER_OR_COOKIE_RE.test(clean)) {
      unsafeServerCache(actionName, 'action() reads Cookie, Authorization, or session/identity headers');
    }
    if (ACCESS_POLICY_RE.test(clean)) {
      unsafeServerCache(actionName, 'action() uses ProjectAccess/AccessPolicy');
    }
  }
}

/** Validates `about.cache` and enforces strict build-time safety rules for `cache.server`. */
export function cacheOffer(
  service: unknown,
  marked: NonNullable<IMarkedAction[typeof ACTION_ABOUT]>,
  options: { readonly capabilities: readonly TActionCapability[]; readonly optionalCapabilities: readonly TActionCapability[] },
): Pick<IDescribedAction, 'cache'> {
  const normalized = normalizeActionCache(marked.name, marked.about?.cache);
  if (!normalized) return {};
  if (marked.stream) {
    invalidCache(marked.name, 'streaming actions cannot declare cache');
  }
  if (normalized.server) {
    assertNoPrivateMetadata(marked, options.capabilities, options.optionalCapabilities);
    assertNoPersonalDependencies(marked.name, service);
    assertNoAuthInMethods(marked.name, service);
  }
  return { cache: normalized };
}
