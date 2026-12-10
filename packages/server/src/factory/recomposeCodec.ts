import { COMPOSED_ENV, ISOLATE_ENTRY_MODULE, RECOMPOSE_MANIFEST_ENTRY, SITE_ENGINE_ENV, UNIVERSAL_GLUE_SOURCE } from '@mosetta/router/core';
import type { ILineInstruction } from '@mosetta/router/core';
import { CALLER_OUTBOUND_BINDING, CODE_IO_BINDING, IDENTITY_HEADER, PERSONAL_MEMORY_BINDING, PLATFORM_BINDING } from '@mosetta/server-action/core';
import type { IStoreConnector } from '@mosetta/stores';
import { parseTar } from '@mosetta/tar';
import { ServerProtocolError } from '../errors';
import type { IMaterializedStoreAsset } from '../storeBoundary';
import type { IWorkerCode, TWorkerModule } from '../types';
import {
  COMPAT_DATE,
  COMPAT_FLAGS,
  RECOMPOSE_MAX_BYTES,
  RECOMPOSE_REFS_MAX,
  SAFE_NAME_RE,
  databaseEnv,
  engineOf,
  grantedEnv,
  isEntityId,
  isLiveSite,
  isSiteIsolate,
  secretsEnv,
  telemetryEnv,
  toBase64,
} from './shared';
import type { IGrants, StoreResolver, TStoreView } from './shared';
import { instructionSourceIdentity } from './sourceIdentity';

function protocolError(message: string): ServerProtocolError {
  return new ServerProtocolError({ appErrorType: 'INVALID_RECOMPOSE_PAYLOAD', message, status: 502 });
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

/** Parses and validates an untrusted tar recomposition payload (`manifest.json` + modules). */
export function parseRecomposeTar(bytes: Uint8Array): Record<string, TWorkerModule> {
  if (bytes.length > RECOMPOSE_MAX_BYTES) throw protocolError(`payload ${bytes.length} bytes > ${RECOMPOSE_MAX_BYTES}`);
  const entries = new Map(parseTar(bytes).map((e: { name: string; data: Uint8Array }) => [e.name, e.data]));
  const rawManifest = entries.get(RECOMPOSE_MANIFEST_ENTRY);
  if (!rawManifest) throw protocolError(`no ${RECOMPOSE_MANIFEST_ENTRY}`);
  const manifest = JSON.parse(new TextDecoder().decode(rawManifest)) as {
    modules?: { entry?: unknown; name?: unknown; type?: unknown }[];
  };
  const extra: Record<string, TWorkerModule> = {};
  for (const m of manifest.modules ?? []) {
    if (typeof m.name !== 'string' || !SAFE_NAME_RE.test(m.name)) throw protocolError(`bad module name ${String(m.name)}`);
    if (m.name === 'index.js' || m.name === ISOLATE_ENTRY_MODULE) throw protocolError(`reserved name ${m.name}`);
    if (typeof m.entry !== 'string') throw protocolError(`bad entry for ${m.name}`);
    const data = entries.get(m.entry);
    if (!data) throw protocolError(`entry ${m.entry} not in payload`);
    if (m.type === 'wasm') extra[m.name] = { wasm: data.slice().buffer };
    else if (m.type === 'esModule') extra[m.name] = new TextDecoder().decode(data);
    else throw protocolError(`bad module type ${String(m.type)} for ${m.name}`);
  }
  return extra;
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
  const total = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let offset = 0;
  for (const part of parts) {
    total.set(part, offset);
    offset += part.length;
  }
  const digest = await crypto.subtle.digest('SHA-256', total.slice().buffer);
  return `+rc:${toBase64(new Uint8Array(digest)).slice(0, 16)}`;
}

/** Computes the SHA-256 identity of the universal glue + compatibility flags. */
export async function computeRuntimeIdentity(): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([UNIVERSAL_GLUE_SOURCE, COMPAT_DATE, COMPAT_FLAGS]));
  return toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).slice(0, 22);
}

/** Builds the Worker Loader isolate cache name incorporating code, identity, source, and runtime. */
export async function buildIsolateName(options: {
  readonly scope: string;
  readonly selector: string;
  readonly epoch: string;
  readonly iso: ILineInstruction;
  readonly request: Request;
  readonly resolver: StoreResolver;
  readonly grants: IGrants;
  readonly extraModules: Record<string, TWorkerModule> | null;
  readonly extraKey: string | null;
  readonly runtimeId: string;
}): Promise<string> {
  const { scope, selector, epoch, iso, request, resolver, grants, extraModules, extraKey, runtimeId } = options;
  const suffix = await extraModulesSuffix(extraModules, extraKey);
  const word = request.headers.get(IDENTITY_HEADER);
  const authority = word
    ? `+who:${toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(word)))).slice(0, 22)}`
    : '';
  const sourceIdentity = iso.cacheId.startsWith('sa:') ? `+src:${await instructionSourceIdentity(iso, resolver)}` : '';
  const grantPart = grants.actionsKey !== null ? `+g:${grants.actionsKey}` : '';
  const viewPart = grants.viewKey ? `+view:${grants.viewKey}` : '';
  return `iso:${scope}|${selector}:${epoch}:${iso.cacheId}${sourceIdentity}${suffix}${grantPart}${authority}${viewPart}+rt:${runtimeId}`;
}

/** Builds the static `IWorkerCode` handed to the Worker Loader (no per-request RPC capabilities). */
export function buildWorkerCode(iso: ILineInstruction, composedModules: Record<string, TWorkerModule>, outbound: unknown): IWorkerCode {
  const site = isSiteIsolate(iso);
  return {
    compatibilityDate: COMPAT_DATE,
    compatibilityFlags: COMPAT_FLAGS,
    mainModule: 'index.js',
    modules: composedModules,
    ...(iso.cacheId.startsWith('sa:') && outbound ? { globalOutbound: outbound } : {}),
    env: {
      ...(iso.data ?? {}),
      ...(site ? {
        [COMPOSED_ENV]: Object.keys(composedModules)
          .filter((n) => n.endsWith('.js') && n !== 'index.js' && n !== ISOLATE_ENTRY_MODULE && !Object.prototype.hasOwnProperty.call(iso.sources ?? {}, n))
          .map((n) => n.slice(0, -'.js'.length)),
        [SITE_ENGINE_ENV]: engineOf(iso.cacheId),
      } : {}),
    },
  };
}

/** Builds per-invocation RPC capability bindings delivered via `getEntrypoint(undefined, { props })`. */
export function buildInvocationBindings(options: {
  readonly iso: ILineInstruction;
  readonly request: Request;
  readonly registry: readonly IStoreConnector[];
  readonly grants: IGrants;
  readonly assets: readonly IMaterializedStoreAsset[];
}): Record<string, unknown> {
  const { iso, request, registry, grants, assets } = options;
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
  };
}
