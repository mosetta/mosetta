import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { StoreCapabilityCore, safeStoreKey } from '@mosetta/stores';
import type { IListedObject, IPutMeta, IStoreCapability, IStoreConnector } from '@mosetta/stores';
import type { IProjectIoOperation, SqlProjectCataloguePublish, SqlProjectIo } from '@mosetta/tenancy';

export type TCodeIoOperation = 'sources.read' | 'sources.write' | 'release.plan' | 'release.push' | 'release.trace' | 'release.sources' | 'release.settle' | 'draft.add' | 'draft.list' | 'builder.edit' | 'builder.release';

export function codeIoPermission(operation: TCodeIoOperation): 'code.edit' | 'code.release' {
  return (operation.startsWith('release.') || operation === 'builder.release') ? 'code.release' : 'code.edit';
}

export const mutableCodeIo = (operation: TCodeIoOperation): boolean => ['sources.write', 'release.push', 'release.trace', 'release.settle', 'draft.add'].includes(operation);

function allowedDraftKey(operation: 'draft.list' | 'draft.add', method: string, key: string): boolean {
  if (operation === 'draft.list') return method === 'GET' && key === 'drafts/pool.json';
  return (method === 'GET' && key === 'modules.json') || (key.startsWith('drafts/') && ['GET', 'PUT', 'DELETE', 'LIST'].includes(method));
}

function allowedSourcesKey(operation: TCodeIoOperation, method: string, key: string): boolean | null {
  if (operation === 'release.sources' || operation === 'release.settle') {
    return key.startsWith('sources/') && (method === 'GET' || (operation === 'release.settle' && method === 'PUT'));
  }
  if (operation.startsWith('sources.')) {
    return key.startsWith('sources/') && (method === 'GET' || (operation === 'sources.write' && method === 'PUT'));
  }
  return null;
}

/** This domain boundary is independent of safeStoreKey and of an S3 provider's broad write mode. */
export function codeIoKeyAllowed(operation: TCodeIoOperation, method: string, key: string): boolean {
  safeStoreKey(key, { allowEmpty: method === 'LIST', allowTrailingSlash: method === 'LIST' });
  const sourcesAllowed = allowedSourcesKey(operation, method, key);
  if (sourcesAllowed !== null) return sourcesAllowed;
  if (operation === 'draft.list' || operation === 'draft.add') return allowedDraftKey(operation, method, key);
  if (operation === 'release.trace') return method === 'PUT' && /^releases\/[A-Za-z0-9_.-]+\.json$/.test(key);
  if (key.startsWith('sources/') || key.startsWith('drafts/') || key.startsWith('releases/')) return false;
  return method === 'GET' || (operation === 'release.push' && method === 'PUT');
}

/** A provider generation describes a destination, never contains or hashes its signing secret. */
export function codeProviderGeneration(providers: readonly IStoreConnector[]): Promise<string> {
  return ProjectCataloguePolicy.hash(JSON.stringify(providers.map((provider) => {
    const connector = provider.connector;
    if (connector.transport !== 's3') throw new IdentityError('INVALID_CONFIG');
    return [provider.name, provider.store, connector.transport, connector.endpoint, connector.bucket, connector.prefix ?? ''];
  }).sort((left, right) => String(left[0]).localeCompare(String(right[0])))));
}

/** The interceptor runs after ConnectorHandle's body hash/SigV4 signing, before actual fetch. */
async function physicalDigest(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  const request = new Request(input, init);
  const bytes = new Uint8Array(await request.arrayBuffer());
  const body = await crypto.subtle.digest('SHA-256', bytes);
  const headers = [...request.headers].sort(([left], [right]) => left.localeCompare(right));
  return ProjectCataloguePolicy.hash(JSON.stringify([request.method, request.url, headers, [...new Uint8Array(body)]]));
}

export interface ICodePhysicalContext {
  readonly executor: SqlProjectIo;
  readonly operation: IProjectIoOperation;
  readonly handle: object | null;
  readonly providerGeneration: string;
  readonly catalogue?: SqlProjectCataloguePublish;
}

/** Trusted Root context only. No credential/provider/checkpoint is part of an application request. */
export class RootCodeStore implements IStoreCapability {
  private readonly provider: IStoreConnector;

  private readonly operation: TCodeIoOperation;

  private readonly context: ICodePhysicalContext;

  private readonly send: typeof fetch;

  constructor(
    ...args: [provider: IStoreConnector, operation: TCodeIoOperation, context: ICodePhysicalContext, send?: typeof fetch]
  ) {
    const [provider, operation, context, send = fetch] = args;
    if (!['public-code', 'private-code'].includes(provider.store) || provider.connector.transport !== 's3'
      || context.providerGeneration !== context.operation.target.providerGeneration
      || codeIoPermission(operation) !== context.operation.permission || (mutableCodeIo(operation) && !context.handle)) {
      throw new IdentityError('INVALID_CONFIG');
    }
    this.provider = provider;
    this.operation = operation;
    this.context = context;
    this.send = send;
  }

  private store(method: string, key: string): StoreCapabilityCore {
    this.key(method, key);
    const context = this.context;
    const send = this.send;
    return new StoreCapabilityCore({ provider: this.provider, mode: mutableCodeIo(this.operation) ? 'read-write' : 'read' }, async (input, init) => {
      const digest = await physicalDigest(input, init);
      const physical = async (checkpoint: () => void) => {
        checkpoint();
        const response = await send(input, { ...init, redirect: 'manual' });
        const body = await response.arrayBuffer();
        if (response.status >= 500 || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        return { confirmed: true as const, status: response.status, value: new Response([204, 205, 304].includes(response.status) ? null : body, response) };
      };
      const reqMethod = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const catalogue = context.catalogue;
      if (this.operation === 'release.push' && key === 'modules.json' && reqMethod === 'PUT') {
        if (!catalogue) throw new IdentityError('INVALID_CONFIG');
        await catalogue.begin();
      }
      if (catalogue && await catalogue.pending()) {
        if (['PUT', 'DELETE'].includes(reqMethod)) return catalogue.step(digest, physical);
        const lease = await catalogue.confirm();
        return (await physical(lease.checkpoint)).value;
      }
      if (['PUT', 'DELETE'].includes(reqMethod) && context.handle) return context.executor.step(context.handle, crypto.randomUUID(), digest, physical);
      const lease = await context.executor.confirm(context.operation);
      return (await physical(lease.checkpoint)).value;
    });
  }

  private key(method: string, key: string): void {
    if (!codeIoKeyAllowed(this.operation, method, key)) throw new IdentityError('FORBIDDEN');
  }

  get(key: string): Promise<Response> {
    return this.store('GET', key).get(key);
  }

  conditionalGet(key: string, etag: string | null): Promise<Response> {
    return this.store('GET', key).conditionalGet(key, etag);
  }

  list(prefix: string): Promise<IListedObject[]> {
    return this.store('LIST', prefix).list(prefix);
  }

  put(key: string, body: string | Uint8Array, meta?: IPutMeta): Promise<Response> {
    return this.store('PUT', key).put(key, body, meta);
  }

  delete(key: string): Promise<Response> {
    return this.store('DELETE', key).delete(key);
  }
}
