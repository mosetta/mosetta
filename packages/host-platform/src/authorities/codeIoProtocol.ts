import { IdentityError } from '@mosetta/identity';
import type { IPutMeta, IStoreConnector } from '@mosetta/stores';
import { CODE_IO_ERROR, CODE_IO_META, CODE_IO_ORIGIN } from '@mosetta/server-action/server';
import { RootCodeStore } from './codeIo';
import { prepareCataloguePlan } from './catalogueRecovery';
import type { ICodePhysicalContext, TCodeIoOperation } from './codeIo';

export interface ICodeIoRuntime {
  readonly operation: TCodeIoOperation;
  readonly physical: ICodePhysicalContext;
  readonly public: IStoreConnector;
  readonly private: IStoreConnector;
}

/** Constructed from native props/current env after body preparation, never application JSON. */
export type TCodeIoRuntime = (options?: { readonly fresh?: boolean }) => Promise<ICodeIoRuntime>;

type TCodeIoAction = 'get' | 'conditional' | 'list' | 'put' | 'delete' | 'trace' | 'finish' | 'build' | 'abandon' | 'indexes';

const VALID_ACTIONS = new Set<string>(['get', 'conditional', 'list', 'put', 'delete', 'trace', 'finish', 'build', 'abandon', 'indexes']);
const POST_ACTIONS = new Set<string>(['put', 'trace', 'finish', 'build', 'abandon', 'indexes']);

const asciiError = (error: unknown): Response => {
  const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  return Response.json({ error: { code: failure.code, message: failure.message } }, {
    status: failure.status,
    headers: { [CODE_IO_ERROR]: '1', 'cache-control': 'private, no-store' },
  });
};

function metaOf(request: Request): IPutMeta {
  const raw = request.headers.get(CODE_IO_META);
  if (raw === null) return {};
  if (raw.length > 4096) throw new IdentityError('INVALID_REQUEST');
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('INVALID_REQUEST');
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).some((name) => !['contentType', 'cacheControl', 'ifMatch', 'ifNoneMatch'].includes(name))
    || Object.values(fields).some((one) => typeof one !== 'string' || one.length > 2048 || /[\r\n]/.test(one))
    || (fields.ifNoneMatch !== undefined && fields.ifNoneMatch !== '*')) throw new IdentityError('INVALID_REQUEST');
  return fields;
}

function parseCodeIoRequest(request: Request): { readonly action: TCodeIoAction; readonly side: 'public' | 'private'; readonly key: string } {
  const url = new URL(request.url);
  const action = url.pathname.slice(1);
  const side = url.searchParams.get('side');
  const key = url.searchParams.get('key');
  if (url.origin !== CODE_IO_ORIGIN || url.username || url.password || url.hash || key === null || (side !== 'public' && side !== 'private')
    || [...url.searchParams.keys()].some((name) => !['key', 'side'].includes(name) || url.searchParams.getAll(name).length !== 1)
    || request.headers.has('authorization') || request.headers.has('cookie')) throw new IdentityError('FORBIDDEN');
  const expectedMethod = POST_ACTIONS.has(action) ? 'POST' : action === 'delete' ? 'DELETE' : 'GET';
  if (!VALID_ACTIONS.has(action) || request.method !== expectedMethod) throw new IdentityError('INVALID_REQUEST');
  return { action: action as TCodeIoAction, side, key };
}

async function handleControlAction(action: 'build' | 'abandon' | 'finish', key: string, options: { readonly side: 'public' | 'private'; readonly runtime: ICodeIoRuntime }): Promise<Response> {
  const { side, runtime } = options;
  if (action === 'build') {
    if (key !== '' || side !== 'private' || !runtime.operation.startsWith('builder.')) throw new IdentityError('FORBIDDEN');
    const lease = await runtime.physical.executor.confirm(runtime.physical.operation);
    lease.checkpoint();
    return Response.json({ deadlineMs: lease.deadlineMs, checkedAtMs: Date.now() }, { headers: { 'cache-control': 'private, no-store' } });
  }
  if (runtime.operation.startsWith('builder.') || key !== '' || !runtime.physical.handle) throw new IdentityError('FORBIDDEN');
  if (action === 'abandon') {
    if (runtime.physical.catalogue && await runtime.physical.catalogue.pending()) {
      await runtime.physical.catalogue.abandon();
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    await runtime.physical.executor.finish(runtime.physical.handle);
    return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
  }
  if (runtime.physical.catalogue && await runtime.physical.catalogue.pending()) await runtime.physical.catalogue.finish();
  await runtime.physical.executor.finish(runtime.physical.handle);
  return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
}

async function executeStoreAction(
  store: RootCodeStore,
  action: Exclude<TCodeIoAction, 'build' | 'abandon' | 'finish' | 'indexes'>,
  options: { readonly key: string; readonly meta: IPutMeta; readonly bytes: Uint8Array | null },
): Promise<Response> {
  switch (action) {
    case 'get':
      return store.get(options.key);
    case 'conditional':
      return store.conditionalGet(options.key, options.meta.ifMatch ?? null);
    case 'list':
      return Response.json(await store.list(options.key));
    case 'delete':
      return store.delete(options.key);
    case 'put':
      return store.put(options.key, options.bytes!, options.meta);
    case 'trace':
      return store.put(options.key, options.bytes!, { contentType: 'application/json; charset=utf-8', ifNoneMatch: '*' });
  }
}

const runtimeOptionsFor = (action: TCodeIoAction): { readonly fresh?: boolean } | undefined => (
  action === 'indexes' ? { fresh: true } : undefined
);

/** The concrete WorkerEntrypoint exposes only fetch and delegates to this event-local function. */
export async function codeIoFetch(request: Request, runtimeOf: TCodeIoRuntime, send: typeof fetch = fetch): Promise<Response> {
  try {
    const { action, side, key } = parseCodeIoRequest(request);
    const meta = metaOf(request);
    const bytes = ['put', 'trace'].includes(action) ? new Uint8Array(await request.arrayBuffer()) : null;
    const runtime = await runtimeOf(runtimeOptionsFor(action));
    if (action === 'indexes') {
      if (key !== '' || side !== 'private') throw new IdentityError('FORBIDDEN');
      await prepareCataloguePlan(runtime, await request.text(), send);
      return new Response(null, { status: 204 });
    }
    if (action === 'build' || action === 'abandon' || action === 'finish') {
      return await handleControlAction(action, key, { side, runtime });
    }
    if (runtime.operation.startsWith('builder.')) throw new IdentityError('FORBIDDEN');
    if (action === 'trace' && (side !== 'private' || runtime.operation !== 'release.push')) throw new IdentityError('FORBIDDEN');
    const store = new RootCodeStore(runtime[side], action === 'trace' ? 'release.trace' : runtime.operation, runtime.physical, send);
    const result = await executeStoreAction(store, action, { key, meta, bytes });
    const headers = new Headers(result.headers);
    headers.set('cache-control', 'private, no-store');
    headers.delete('set-cookie');
    return new Response(result.body, { status: result.status, statusText: result.statusText, headers });
  } catch (error) {
    // safe: all code-io exceptions are normalized into bounded ASCII error responses
    return asciiError(error);
  }
}
