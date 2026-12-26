import { COMPOSED_ENV, ISOLATE_ENTRY_MODULE, SITE_ENGINE_ENV, UNIVERSAL_GLUE_SOURCE } from '@mosetta/router/core';
import type { ILineInstruction } from '@mosetta/router/core';
import { CALLER_OUTBOUND_BINDING, CODE_IO_BINDING, PERSONAL_MEMORY_BINDING, PLATFORM_BINDING } from '@mosetta/server-action/core';
import type { IStoreConnector } from '@mosetta/stores';
import { ServerProtocolError } from '../errors';
import { SITE_PREFIX, SITE_PREVIEW_PREFIX } from '../siteComposition';
import type { IMaterializedStoreAsset } from '../storeBoundary';
import type { IWorkerCode, TWorkerModule } from '../types';
import { ACTION_TARGET_BINDING } from './actionBundle';
import type { IActionBundle } from './actionBundle';
import {
  COMPAT_DATE,
  COMPAT_FLAGS,
  RECOMPOSE_REFS_MAX,
  databaseEnv,
  engineOf,
  grantedEnv,
  isEntityId,
  isLiveSite,
  isSiteIsolate,
  secretsEnv,
  sitePolicyEnv,
  telemetryEnv,
  toBase64,
} from './shared';
import type { IGrants, TStoreView } from './shared';

function protocolError(message: string): ServerProtocolError {
  return new ServerProtocolError({ appErrorType: 'INVALID_RECOMPOSE_PAYLOAD', message, status: 502 });
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
  return `{${entries.join(',')}}`;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    total.set(part, offset);
    offset += part.length;
  }
  return total;
}

/** Parses and validates a recomposition-by-reference JSON payload (`{ ids }`). */
export function parseRecomposeRefs(body: string): string[] {
  if (body.length > 64 * 1024) throw protocolError('request too large');
  const parsed = JSON.parse(body) as { ids?: unknown };
  if (!Array.isArray(parsed.ids) || parsed.ids.length === 0) throw protocolError('no ids');
  if (parsed.ids.length > RECOMPOSE_REFS_MAX) throw protocolError(`more than ${RECOMPOSE_REFS_MAX} ids`);
  for (const id of parsed.ids) {
    if (typeof id !== 'string' || !isEntityId(id)) throw protocolError(`bad id ${String(id)}`);
  }
  return parsed.ids as string[];
}

/** Computes a deterministic suffix for extra recomposed modules (known key or SHA-256 hash). */
export async function extraModulesSuffix(extraModules: Record<string, TWorkerModule> | null, extraKey: string | null): Promise<string> {
  if (!extraModules) return '';
  if (extraKey !== null) return `+rl:${extraKey}`;
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [name, mod] of Object.entries(extraModules).sort(([a], [b]) => a.localeCompare(b))) {
    parts.push(encoder.encode(`${name}\0`), typeof mod === 'string' ? encoder.encode(mod) : new Uint8Array(mod.wasm));
  }
  const digest = await crypto.subtle.digest('SHA-256', concatBytes(parts).slice().buffer);
  return `+rc:${toBase64Url(new Uint8Array(digest)).slice(0, 16)}`;
}

/** Computes the SHA-256 identity of the universal glue + compatibility flags. */
export async function computeRuntimeIdentity(): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([UNIVERSAL_GLUE_SOURCE, COMPAT_DATE, COMPAT_FLAGS]));
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).slice(0, 22);
}

/**
 * Computes the content-addressed SHA-256 digest of a materialized `IWorkerCode`:
 * all module bytes (JS + WASM), static worker env, globalOutbound presence, and runtime identity.
 */
export async function computeWorkerCodeHash(workerCode: IWorkerCode, runtimeId: string): Promise<string> {
  const encoder = new TextEncoder();
  const hasOutbound = Boolean(workerCode.globalOutbound);
  const parts: Uint8Array[] = [
    encoder.encode(`rt:${runtimeId}\0out:${hasOutbound ? '1' : '0'}\0env:${canonicalJson(workerCode.env ?? {})}\0`),
  ];
  const entries = Object.entries(workerCode.modules).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, mod] of entries) {
    if (name === 'index.js') continue;
    const payload = typeof mod === 'string' ? encoder.encode(mod) : new Uint8Array(mod.wasm);
    const kind = typeof mod === 'string' ? 'js' : 'wasm';
    parts.push(encoder.encode(`${kind}:${name}:${payload.byteLength}\0`), payload, encoder.encode('\0'));
  }
  const digest = await crypto.subtle.digest('SHA-256', concatBytes(parts).slice().buffer);
  return toBase64Url(new Uint8Array(digest)).slice(0, 22);
}

/**
 * Builds the content-addressed Worker Loader isolate name (Variant 1a):
 * - Excludes per-request/per-session/metadata multipliers (`+who:`, `epoch`, `+assets:`, `+g:`, `+view:`).
 * - Trusted `@mosetta/*` system catalog ServerActions share `sys:<pkg>@<ver>:<codeHash>` across projects.
 * - Custom/project ServerActions and stateful SSR site lines stay project-isolated (`prj:<scope>:...:<codeHash>`).
 */
export async function buildIsolateName(options: {
  readonly scope: string;
  readonly iso: ILineInstruction;
  readonly actionBundle?: IActionBundle | null;
  readonly workerCode: IWorkerCode;
  readonly runtimeId: string;
  readonly extraKey?: string | null;
}): Promise<string> {
  const { scope, iso, actionBundle = null, workerCode, runtimeId, extraKey = null } = options;
  const codeHash = await computeWorkerCodeHash(workerCode, runtimeId);
  if (iso.cacheId.startsWith('sa:')) {
    if (actionBundle?.trustedSystem) {
      return `sys:${actionBundle.release}:${codeHash}`;
    }
    const target = actionBundle ? actionBundle.release : iso.cacheId.slice(3);
    return `prj:${scope}:sa:${target}:${codeHash}`;
  }
  if (isSiteIsolate(iso)) {
    const prefix = isLiveSite(iso) ? SITE_PREFIX : SITE_PREVIEW_PREFIX;
    const overrideAt = iso.cacheId.indexOf('+o:');
    const overrideSuffix = overrideAt >= 0 ? iso.cacheId.slice(overrideAt) : '';
    const rl = extraKey !== null ? `+rl:${extraKey}` : '';
    return `prj:${scope}:${prefix}${engineOf(iso.cacheId)}:${codeHash}${overrideSuffix}${rl}`;
  }
  return `prj:${scope}:${iso.cacheId}:${codeHash}`;
}

/**
 * Builds the static `IWorkerCode` handed to the Worker Loader.
 * ServerAction isolates receive an empty static `env` so project-specific metadata and RPC bindings
 * arrive exclusively per invocation via `getEntrypoint(undefined, { props: { bindings } })`.
 */
export function buildWorkerCode(iso: ILineInstruction, composedModules: Record<string, TWorkerModule>, outbound: unknown): IWorkerCode {
  const site = isSiteIsolate(iso);
  const action = iso.cacheId.startsWith('sa:');
  return {
    compatibilityDate: COMPAT_DATE,
    compatibilityFlags: COMPAT_FLAGS,
    mainModule: 'index.js',
    modules: composedModules,
    ...(action && outbound ? { globalOutbound: outbound } : {}),
    env: site
      ? {
        ...(iso.data ?? {}),
        [COMPOSED_ENV]: Object.keys(composedModules)
          .filter((n) => n.endsWith('.js') && n !== 'index.js' && n !== ISOLATE_ENTRY_MODULE && !Object.prototype.hasOwnProperty.call(iso.sources ?? {}, n))
          .map((n) => n.slice(0, -'.js'.length)),
        [SITE_ENGINE_ENV]: engineOf(iso.cacheId),
      }
      : action
        ? {}
        : { ...(iso.data ?? {}) },
  };
}

/** Builds per-invocation RPC capability bindings delivered via `getEntrypoint(undefined, { props })`. */
export function buildInvocationBindings(options: {
  readonly iso: ILineInstruction;
  readonly request: Request;
  readonly registry: readonly IStoreConnector[];
  readonly grants: IGrants;
  readonly assets: readonly IMaterializedStoreAsset[];
  readonly actionTarget?: string | null;
}): Record<string, unknown> {
  const { iso, request, registry, grants, assets, actionTarget = null } = options;
  const view: TStoreView = iso.cacheId.startsWith('sa:') ? 'action' : isLiveSite(iso) ? 'public' : 'preview';
  return {
    ...grantedEnv({ iso, registry, grant: (grant) => grants.store(grant, request, view, assets), actionGrants: grants.actions }),
    ...secretsEnv(iso, grants.secrets),
    ...databaseEnv(iso, grants.database),
    ...telemetryEnv(iso, grants.telemetry),
    [CALLER_OUTBOUND_BINDING]: view === 'action' ? grants.callerOutbound : null,
    [PERSONAL_MEMORY_BINDING]: view === 'action' ? grants.personal ?? null : null,
    [PLATFORM_BINDING]: view === 'action' ? grants.platform ?? null : null,
    [CODE_IO_BINDING]: view === 'action' ? grants.code ?? null : null,
    ...sitePolicyEnv(iso, grants),
    ...(actionTarget ? { [ACTION_TARGET_BINDING]: actionTarget } : {}),
  };
}
