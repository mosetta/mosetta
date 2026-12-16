import {
  type IReleaseArtifactBinding,
  isReleaseArtifactBindingKey,
  parseReleaseArtifactBinding,
  releaseArtifactBindingKey,
  releaseArtifactHash,
  RELEASE_SIDES,
} from '@mosetta/build/release-artifacts';
import { RELEASE_STORE_CONTRACT_KEY } from '@mosetta/build/release-store-contract';
import { DEPS_INDEX_KEY, isPaletteAllowedKey, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { StoreCapabilityCore, safeStoreKey, type IListedObject, type IPutMeta, type IStoreCapability, type IStoreConnector } from '@mosetta/stores';
import type { IProjectIoOperation, SqlProjectCataloguePublish, SqlProjectIo } from '@mosetta/tenancy';
import { physicalDigest, recordReservation } from './releaseInventory';
import { persistReceipt } from './catalogueReceipt';
import { allowedDraftKey } from './codeIoDrafts';
import { allowedReleaseKey, validateContractWrite } from './codeIoReleaseKeys';

export type TCodeIoOperation = 'sources.read' | 'sources.write' | 'release.plan' | 'release.push' | 'release.trace' | 'release.sources' | 'release.settle' | 'draft.add' | 'draft.list' | 'builder.edit' | 'builder.release';

export interface ICodeIoKeyOptions {
  /** Owning palette brand when operating inside a shared project code store (`projects/{subdomain}/`). */
  readonly palette?: string;
  readonly side?: 'public' | 'private';
  readonly ifMatch?: string;
  readonly ifNoneMatch?: string;
}

export function codeIoPermission(operation: TCodeIoOperation): 'code.edit' | 'code.release' {
  return (operation.startsWith('release.') || operation === 'builder.release') ? 'code.release' : 'code.edit';
}

export const mutableCodeIo = (operation: TCodeIoOperation): boolean => ['sources.write', 'release.push', 'release.trace', 'release.settle', 'draft.add'].includes(operation);

interface IKeyCheckInput {
  readonly operation: TCodeIoOperation;
  readonly method: string;
  readonly key: string;
  readonly options?: ICodeIoKeyOptions;
}

function allowedSourcesKey(input: IKeyCheckInput): boolean | null {
  const { operation, method, key, options } = input;
  const isSource = operation === 'release.sources' || operation === 'release.settle' || operation.startsWith('sources.');
  if (!isSource) return null;
  if (!key.startsWith('sources/')) return false;
  const mayWrite = operation === 'release.settle' || operation === 'sources.write';
  if (method !== 'GET' && !(mayWrite && method === 'PUT')) return false;
  const palette = options?.palette;
  if (palette && method === 'PUT' && key.startsWith('sources/blobs/') && options.ifNoneMatch !== '*') return false;
  return !palette || isPaletteAllowedKey(palette, key, 'sources');
}

/** This domain boundary is independent of safeStoreKey and of an S3 provider's broad write mode. */
export function codeIoKeyAllowed(
  ...args: [operation: TCodeIoOperation, method: string, key: string, options?: ICodeIoKeyOptions]
): boolean {
  const [operation, method, key, options] = args;
  safeStoreKey(key, { allowEmpty: method === 'LIST', allowTrailingSlash: method === 'LIST' });
  const input: IKeyCheckInput = { operation, method, key, options };
  const sourcesAllowed = allowedSourcesKey(input);
  if (sourcesAllowed !== null) return sourcesAllowed;
  if (operation === 'draft.list' || operation === 'draft.add') return allowedDraftKey(input);
  if (operation === 'release.trace') return method === 'PUT' && /^releases\/[A-Za-z0-9_.-]+\.json$/.test(key);
  return allowedReleaseKey(input);
}

/** A provider generation describes a destination, never contains or hashes its signing secret. */
export function codeProviderGeneration(providers: readonly IStoreConnector[]): Promise<string> {
  return ProjectCataloguePolicy.hash(JSON.stringify(providers.map((provider) => {
    const connector = provider.connector;
    if (connector.transport !== 's3') throw new IdentityError('INVALID_CONFIG');
    return [provider.name, provider.store, connector.transport, connector.endpoint, connector.bucket, connector.prefix ?? ''];
  }).sort((left, right) => String(left[0]).localeCompare(String(right[0])))));
}

export interface ICodePhysicalContext {
  readonly executor: SqlProjectIo;
  readonly operation: IProjectIoOperation;
  readonly handle: object | null;
  readonly providerGeneration: string;
  readonly catalogue?: SqlProjectCataloguePublish;
  readonly releaseStores?: Readonly<Record<'public' | 'private', IStoreConnector>>;
  /** Invocation-scoped cache of cryptographically verified immutable release bindings. */
  readonly verifiedBindings?: Map<string, IReleaseArtifactBinding>;
}

type TPhysicalSend = (checkpoint: () => void) => Promise<{ confirmed: true; status: number; value: Response }>;
interface ICodeStoreOptions {
  readonly meta?: IPutMeta;
  readonly repeatable?: boolean;
}

/** Trusted Root context only. No credential/provider/checkpoint is part of an application request. */
export class RootCodeStore implements IStoreCapability {
  private readonly provider: IStoreConnector;

  private readonly operation: TCodeIoOperation;

  private readonly context: ICodePhysicalContext;

  private readonly send: typeof fetch;

  private readonly palette?: string;

  private readonly side: 'public' | 'private';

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
    this.side = provider.store === 'public-code' ? 'public' : 'private';
    this.operation = operation;
    this.context = context;
    this.send = send.bind(globalThis);
    this.palette = context.operation.target.name.startsWith('palettes/')
      ? context.operation.target.name.slice('palettes/'.length)
      : undefined;
  }

  private async sendRepeatable(physical: TPhysicalSend): Promise<Response> {
    // A release binding permits only one byte string. Lost acknowledgements leave it retryable.
    const { catalogue, executor, operation } = this.context;
    const lease = catalogue && await catalogue.pending() ? await catalogue.confirm() : await executor.confirm(operation);
    return (await physical(lease.checkpoint)).value;
  }

  private store(method: string, key: string, { meta, repeatable }: ICodeStoreOptions = {}): StoreCapabilityCore {
    this.key(method, key, meta);
    const context = this.context;
    const send = this.send;
    return new StoreCapabilityCore({ provider: this.provider, mode: mutableCodeIo(this.operation) ? 'read-write' : 'read' }, async (input, init) => {
      const physical: TPhysicalSend = async (checkpoint) => {
        checkpoint();
        const response = await send(input, { ...init, redirect: 'manual' });
        const body = await response.arrayBuffer();
        if (response.status >= 500 || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        return { confirmed: true, status: response.status, value: new Response([204, 205, 304].includes(response.status) ? null : body, response) };
      };
      if (repeatable) return this.sendRepeatable(physical);
      const catalogue = context.catalogue;
      const digest = await physicalDigest(input, init);
      if (this.operation === 'release.push' && key === STORE_INDEX_KEY && method === 'PUT') {
        if (!catalogue) throw new IdentityError('INVALID_CONFIG');
        await catalogue.begin();
      }
      if (catalogue && await catalogue.pending()) {
        if (method === 'PUT' && key === STORE_INDEX_KEY) {
          const request = new Request(input, init);
          const hash = await ProjectCataloguePolicy.hash(await request.text());
          return catalogue.step(digest, physical, { side: this.provider.store === 'public-code' ? 'public' : 'private', hash,
            match: request.headers.get('if-match'), noneMatch: request.headers.get('if-none-match') });
        }
        if (this.operation === 'release.trace') {
          const text = await new Request(input, init).text(), hash = await ProjectCataloguePolicy.hash(text);
          const lease = await catalogue.confirm();
          lease.checkpoint();
          const receipt = new StoreCapabilityCore({ provider: this.provider, mode: 'read-write' }, (request, init) => send(request, { ...init, redirect: 'manual' }));
          await persistReceipt(receipt, { id: context.operation.id, digest: hash, text });
          return catalogue.step(digest, physical, { trace: key, hash });
        }
        if (['PUT', 'DELETE'].includes(method)) return catalogue.step(digest, physical);
        const lease = await catalogue.confirm();
        return (await physical(lease.checkpoint)).value;
      }
      if (['PUT', 'DELETE'].includes(method) && context.handle) return context.executor.step(context.handle, crypto.randomUUID(), digest, physical);
      const lease = await context.executor.confirm(context.operation);
      return (await physical(lease.checkpoint)).value;
    });
  }

  private key(method: string, key: string, meta?: IPutMeta): void {
    const allowed = codeIoKeyAllowed(this.operation, method, key, {
      ...(this.palette ? { palette: this.palette } : {}),
      side: this.side,
      ...(meta?.ifMatch ? { ifMatch: meta.ifMatch } : {}),
      ...(meta?.ifNoneMatch ? { ifNoneMatch: meta.ifNoneMatch } : {}),
    });
    if (!allowed) throw new IdentityError('FORBIDDEN');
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

  private storeFor(side: 'public' | 'private'): RootCodeStore {
    if (this.side === side) return this;
    const provider = this.context.releaseStores?.[side];
    if (!provider) throw new IdentityError('INVALID_CONFIG');
    return new RootCodeStore(provider, this.operation, this.context, this.send);
  }

  private async bindingOf(marker: string): Promise<{ binding: IReleaseArtifactBinding; text: string }> {
    const result = await this.storeFor('private').get(marker);
    if (!result.ok) {
      if (result.status === 404) throw new IdentityError('FORBIDDEN');
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const text = await result.text();
    const binding = parseReleaseArtifactBinding(marker, JSON.parse(text));
    if (!binding) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { binding, text };
  }

  private async validateBinding(key: string, body: string | Uint8Array): Promise<IReleaseArtifactBinding | null> {
    const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
    if (this.side === 'public') {
      const held = await this.bindingOf(key);
      if (!Object.keys(held.binding.public).length || text !== await releaseArtifactHash(held.text)) {
        throw new IdentityError('FORBIDDEN');
      }
      return held.binding;
    }
    const binding = parseReleaseArtifactBinding(key, JSON.parse(text));
    if (!binding || RELEASE_SIDES.some((side) => Object.keys(binding[side]).some((file) => !codeIoKeyAllowed('release.push', 'PUT', file, {
      palette: this.palette, side, ifNoneMatch: '*',
    })))) throw new IdentityError('INVALID_REQUEST');
    return Object.keys(binding.public).length === 0 ? binding : null;
  }

  private async validateArtifact(marker: string, key: string, body: string | Uint8Array): Promise<void> {
    const bodyHash = await releaseArtifactHash(body);
    const cached = this.context.verifiedBindings?.get(marker);
    if (cached) {
      if (cached[this.side][key] !== bodyHash) throw new IdentityError('FORBIDDEN');
      return;
    }
    const held = await this.bindingOf(marker);
    if (held.binding[this.side][key] !== bodyHash) throw new IdentityError('FORBIDDEN');
    if (Object.keys(held.binding.public).length > 0) {
      const res = await this.storeFor('public').get(marker);
      if (!res.ok || await res.text() !== await releaseArtifactHash(held.text)) throw new IdentityError('FORBIDDEN');
    }
    this.context.verifiedBindings?.set(marker, held.binding);
  }

  private async validateReleaseWrite(key: string, body: string | Uint8Array, meta?: IPutMeta): Promise<{ repeatable: boolean; readyBinding?: IReleaseArtifactBinding | null }> {
    if (this.operation !== 'release.push') return { repeatable: false };
    if (key === RELEASE_STORE_CONTRACT_KEY) {
      validateContractWrite(body, meta);
      return { repeatable: true };
    }
    // The next plan re-reads and merges the dependency registry after a lost CAS acknowledgement.
    if (this.side === 'public' && key === DEPS_INDEX_KEY && (meta?.ifNoneMatch === '*' || meta?.ifMatch?.startsWith('"'))) return { repeatable: true };
    const binding = isReleaseArtifactBindingKey(key);
    const marker = releaseArtifactBindingKey(this.side, key);
    if (!binding && !marker) return { repeatable: false };
    if (meta?.ifMatch) throw new IdentityError('INVALID_REQUEST');
    if (binding) return { repeatable: true, readyBinding: await this.validateBinding(key, body) };
    await this.validateArtifact(marker!, key, body);
    return { repeatable: true };
  }

  async put(key: string, body: string | Uint8Array, meta?: IPutMeta): Promise<Response> {
    this.key('PUT', key, meta);
    const { repeatable, readyBinding } = await this.validateReleaseWrite(key, body, meta);
    if (repeatable && releaseArtifactBindingKey(this.side, key) !== null) {
      // The binding serializes current writers. A legacy object can predate the binding.
      const current = await this.get(key);
      if (current.status !== 404) {
        if (!current.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
        await current.body?.cancel();
        return new Response(null, { status: 412 });
      }
      await current.body?.cancel();
    }
    if (repeatable && isReleaseArtifactBindingKey(key)) {
      const inventory = new StoreCapabilityCore({ provider: this.provider, mode: 'read-write' },
        (req, opts) => this.sendRepeatable(async (checkpoint) => {
          checkpoint();
          const value = await this.send(req, { ...opts, redirect: 'manual' });
          return { confirmed: true, status: value.status, value };
        }));
      await recordReservation(inventory, key, typeof body === 'string' ? new TextEncoder().encode(body).length : body.byteLength);
    }
    const response = await this.store('PUT', key, { meta, repeatable }).put(key, body, meta);
    if (readyBinding && response.ok) this.context.verifiedBindings?.set(key, readyBinding);
    return response;
  }

  delete(key: string): Promise<Response> {
    return this.store('DELETE', key).delete(key);
  }
}
