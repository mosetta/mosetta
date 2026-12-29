import { paletteDatabaseScope } from '@mosetta/host-platform/platform';
import type { IWorkerCode, IWorkerLoader, IWorkerStub } from '@mosetta/server/types';
import type { TRuntimeContextPolicy } from '../../types/runtimeTypes';
import { RuntimeHostError } from '../../errors/runtimeHostError';
import { encodeBase64Bytes } from '../sqlAdapter';
import type { INativeDynamicModuleInput, INativeLoaderBinding, INativeLoaderEvalOptions } from './nativeTypes';

export interface ICapDescriptor {
  readonly __mosettaCap: 'database' | 'store' | 'secrets' | 'fetcher' | 'telemetry';
  readonly target?: string;
  readonly project?: string;
  readonly grant?: unknown;
  readonly props?: unknown;
  readonly service?: string;
}

const CAP_DESCRIPTORS = new WeakMap<object, ICapDescriptor>();

/** Associates a serializable cross-isolate capability descriptor with an in-host capability object. */
export function registerCapDescriptor<T extends object>(target: T, descriptor: ICapDescriptor): T {
  CAP_DESCRIPTORS.set(target, descriptor);
  return target;
}

/** Reads the cross-isolate capability descriptor for an object, if registered. */
export function getCapDescriptor(value: unknown): ICapDescriptor | null {
  if (!value || typeof value !== 'object') return null;
  return CAP_DESCRIPTORS.get(value) ?? null;
}

interface ISerializedProps {
  readonly contextPolicy?: TRuntimeContextPolicy;
  readonly propsJson: string | null;
  readonly projectId: string | null;
  readonly dbNamespace: string | null;
  readonly dbReadOnly?: boolean;
  readonly ownerProjectId?: string;
  readonly onTelemetry?: INativeLoaderEvalOptions['onTelemetry'];
}

function plainValue(value: unknown): unknown {
  if (value && typeof value === 'object' && '__mosettaCap' in value) {
    throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Unregistered capability');
  }
  return value;
}

function collectorOwner(cap: ICapDescriptor | null): string | undefined {
  if (cap?.__mosettaCap !== 'fetcher' || cap.service !== 'CallerOutbound' || cap.target !== 'sys:platform') return undefined;
  const binding = (cap.props as { binding?: { palette?: string; projectId?: string } } | undefined)?.binding;
  return binding?.palette === '@mosetta/telemetry' && typeof binding.projectId === 'string' ? binding.projectId : undefined;
}

function telemetryCallback(value: unknown): INativeLoaderEvalOptions['onTelemetry'] {
  if (!value || typeof value !== 'object' || '__mosettaCap' in value || !('emit' in value) || typeof value.emit !== 'function') {
    return undefined;
  }
  const binding = value as { emit(events: readonly unknown[]): void | Promise<void> };
  return (events) => binding.emit(events);
}

function bindingOwner(scope: ReturnType<typeof paletteDatabaseScope>, callerOwner?: string): string | undefined {
  if (scope && callerOwner && scope.projectId !== callerOwner) {
    throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Inconsistent project grants');
  }
  return scope?.projectId ?? callerOwner;
}

function databaseScope(value: unknown): ReturnType<typeof paletteDatabaseScope> {
  return value && typeof value === 'object' ? paletteDatabaseScope(value) : undefined;
}

function serializeBindings(rawBindings: unknown): {
  readonly serialized: Record<string, unknown>;
  readonly projectId: string | null;
  readonly dbNamespace: string | null;
  readonly dbReadOnly?: boolean;
  readonly ownerProjectId?: string;
  readonly onTelemetry?: INativeLoaderEvalOptions['onTelemetry'];
} {
  const serialized: Record<string, unknown> = {};
  let projectId: string | null = null;
  let dbNamespace: string | null = null;
  let scope: ReturnType<typeof paletteDatabaseScope>;
  if (!rawBindings || typeof rawBindings !== 'object' || Array.isArray(rawBindings)) {
    return { serialized, projectId, dbNamespace };
  }
  const bindings = rawBindings as Record<string, unknown>;
  const callerOwner = collectorOwner(getCapDescriptor(bindings.CALLER_OUTBOUND));
  const onTelemetry = telemetryCallback(bindings.TELEMETRY);
  for (const [key, value] of Object.entries(bindings)) {
    if (value === undefined) continue;
    const db = databaseScope(value);
    const cap: ICapDescriptor | null = db ? { __mosettaCap: 'database', project: db.databaseId } : getCapDescriptor(value);
    if (cap) {
      if (cap.__mosettaCap === 'database' && cap.project) {
        if (projectId) throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Ambiguous database grants');
        scope = db;
        projectId = cap.project;
        dbNamespace = `app_${cap.project}`;
      }
      serialized[key] = cap;
    } else if (key === 'TELEMETRY' && onTelemetry) {
      serialized[key] = { __mosettaCap: 'telemetry', returnToLoader: true };
    } else if (typeof value !== 'function') {
      serialized[key] = plainValue(value);
    }
  }
  return {
    serialized, projectId, dbNamespace, onTelemetry, ownerProjectId: bindingOwner(scope, callerOwner),
    ...(scope ? { dbReadOnly: scope.readOnly } : {}),
  };
}

function serializeProps(props: Record<string, unknown> | undefined): ISerializedProps {
  if (!props || typeof props !== 'object') {
    return { propsJson: null, projectId: null, dbNamespace: null };
  }
  const { serialized, ...grant } = serializeBindings(props.bindings);
  const policy = props.contextPolicy;
  if (policy !== undefined && policy !== 'isolated' && policy !== 'reusable') {
    throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Unknown JS context policy');
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (key === 'bindings' || key === 'contextPolicy' || typeof value === 'function' || value === undefined) continue;
    out[key] = value;
  }
  out.bindings = serialized;
  return { propsJson: JSON.stringify(out), contextPolicy: policy, ...grant };
}

function serializeModules(code: IWorkerCode): Record<string, INativeDynamicModuleInput> {
  const out: Record<string, INativeDynamicModuleInput> = {};
  for (const [name, mod] of Object.entries(code.modules)) {
    if (typeof mod === 'string') {
      out[name] = { kind: 'esm', source: mod };
    } else {
      out[name] = { kind: 'wasm', bytes_base64: encodeBase64Bytes(new Uint8Array(mod.wasm)) };
    }
  }
  return out;
}

// Match the native dynamic graph count. Handler revisions must not retain
// every static environment ever seen by a long-lived platform worker.
const MAX_KNOWN_GRAPHS = 512;

interface IStaticMeta {
  readonly entry: string;
  readonly staticEnvJson: string;
  readonly allowOutboundFetch: boolean;
}

/**
 * Portable `IWorkerLoader` backed by `mosetta-rt`'s native `env.LOADER.eval(...)` host op.
 * Uses a warm cache-hit fast path (`modules: null`) and materializes modules only on cache miss.
 */
export class NativeWorkerLoader implements IWorkerLoader {
  readonly supportsContextPolicy: boolean;

  private readonly loader: INativeLoaderBinding;

  private readonly knownStaticMeta = new Map<string, IStaticMeta>();

  private remember(name: string, meta: IStaticMeta): void {
    this.knownStaticMeta.delete(name);
    this.knownStaticMeta.set(name, meta);
    if (this.knownStaticMeta.size > MAX_KNOWN_GRAPHS) {
      const oldest = this.knownStaticMeta.keys().next();
      if (!oldest.done) this.knownStaticMeta.delete(oldest.value);
    }
  }

  constructor(loader: INativeLoaderBinding) {
    this.supportsContextPolicy = loader.supportsContextPolicy === true;
    this.loader = loader;
  }

  get(name: string, factory: () => IWorkerCode | Promise<IWorkerCode>): IWorkerStub {
    return {
      getEntrypoint: (_entrypoint?: string, options?: { readonly props: Record<string, unknown> }) => ({
        fetch: async (request: Request): Promise<Response> => {
          const grant = serializeProps(options?.props);
          if (grant.contextPolicy === 'isolated' && !this.supportsContextPolicy) {
            throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Native host does not support isolated JS contexts');
          }
          const cached = this.knownStaticMeta.get(name);
          const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
          const backupReq = cached && hasBody ? request.clone() : null;

          if (cached) {
            this.remember(name, cached);
            const warmResult = await this.loader.eval(
              {
                workerName: name,
                entry: cached.entry,
                modules: null,
                staticEnvJson: cached.staticEnvJson,
                ...grant,
                allowOutboundFetch: cached.allowOutboundFetch,
              },
              request,
            );
            if (warmResult instanceof Response) return warmResult;
          }

          const code = await factory();
          const entry = code.mainModule || 'index.js';
          const staticEnvJson = JSON.stringify(code.env ?? {});
          // The loader contract reserves null for network-free jobs (e.g. migrations).
          // An omitted service uses Rust public egress with its own SSRF checks and limits.
          const allowOutboundFetch = code.globalOutbound === undefined || Boolean(code.globalOutbound);
          this.remember(name, { entry, staticEnvJson, allowOutboundFetch });

          const coldResult = await this.loader.eval(
            {
              workerName: name,
              entry,
              modules: serializeModules(code),
              staticEnvJson,
              ...grant,
              allowOutboundFetch,
            },
            backupReq ?? request,
          );
          if (coldResult instanceof Response) return coldResult;
          return new Response('Native dynamic isolate loader returned unexpected cache miss', { status: 502 });
        },
      }),
    };
  }
}
