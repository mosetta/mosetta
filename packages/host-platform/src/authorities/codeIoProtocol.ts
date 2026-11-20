import { IdentityError } from '@mosetta/identity';
import type { IStoreConnector, IPutMeta } from '@mosetta/stores';
import { CODE_IO_ORIGIN, CODE_IO_ERROR, CODE_IO_META } from '@mosetta/server-action/server';
import { RootCodeStore } from './codeIo';
import type { ICodePhysicalContext, TCodeIoOperation } from './codeIo';

export interface ICodeIoRuntime {
  readonly operation: TCodeIoOperation;
  readonly physical: ICodePhysicalContext;
  readonly public: IStoreConnector;
  readonly private: IStoreConnector;
}
/** Constructed from native props/current env after body preparation, never application JSON. */
export type TCodeIoRuntime = () => Promise<ICodeIoRuntime>;
const asciiError = (error: unknown): Response => {
  const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  return Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status,
    headers: { [CODE_IO_ERROR]: '1', 'cache-control': 'private, no-store' } });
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
    || fields.ifNoneMatch !== undefined && fields.ifNoneMatch !== '*') throw new IdentityError('INVALID_REQUEST');
  return fields;
}

/** The concrete WorkerEntrypoint exposes only fetch and delegates to this event-local function. */
export async function codeIoFetch(request: Request, runtimeOf: TCodeIoRuntime, send: typeof fetch = fetch): Promise<Response> {
  try {
    const url = new URL(request.url);
    const action = url.pathname.slice(1), side = url.searchParams.get('side'), key = url.searchParams.get('key');
    if (url.origin !== CODE_IO_ORIGIN || url.username || url.password || url.hash || key === null || side !== 'public' && side !== 'private'
      || [...url.searchParams.keys()].some((name) => !['key', 'side'].includes(name))
      || [...url.searchParams.keys()].some((name) => url.searchParams.getAll(name).length !== 1)
      || request.headers.has('authorization') || request.headers.has('cookie')) throw new IdentityError('FORBIDDEN');
    if (!['get', 'conditional', 'list', 'put', 'delete', 'trace', 'finish', 'build', 'abandon'].includes(action)
      || request.method !== (['put', 'trace', 'finish', 'build', 'abandon'].includes(action) ? 'POST' : action === 'delete' ? 'DELETE' : 'GET')) throw new IdentityError('INVALID_REQUEST');
    const meta = metaOf(request), bytes = ['put', 'trace'].includes(action) ? new Uint8Array(await request.arrayBuffer()) : null;
    const runtime = await runtimeOf();
    if (action === 'build') {
      if (key !== '' || side !== 'private' || !runtime.operation.startsWith('builder.')) throw new IdentityError('FORBIDDEN');
      const lease = await runtime.physical.executor.confirm(runtime.physical.operation); lease.checkpoint();
      return Response.json({ deadlineMs: lease.deadlineMs, checkedAtMs: Date.now() }, { headers: { 'cache-control': 'private, no-store' } });
    }
    if (runtime.operation.startsWith('builder.')) throw new IdentityError('FORBIDDEN');
    if (action === 'abandon') {
      if (key !== '' || !runtime.physical.handle) throw new IdentityError('FORBIDDEN');
      if (runtime.physical.catalogue && await runtime.physical.catalogue.pending()) {
        await runtime.physical.catalogue.abandon(); throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      await runtime.physical.executor.finish(runtime.physical.handle);
      return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
    }
    if (action === 'finish') {
      if (key !== '' || !runtime.physical.handle) throw new IdentityError('FORBIDDEN');
      if (runtime.physical.catalogue && await runtime.physical.catalogue.pending()) await runtime.physical.catalogue.finish();
      await runtime.physical.executor.finish(runtime.physical.handle);
      return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
    }
    if (action === 'trace' && (side !== 'private' || runtime.operation !== 'release.push')) throw new IdentityError('FORBIDDEN');
    const store = new RootCodeStore(runtime[side], action === 'trace' ? 'release.trace' : runtime.operation, runtime.physical, send);
    const result = action === 'get' ? await store.get(key) : action === 'conditional' ? await store.conditionalGet(key, meta.ifMatch ?? null)
      : action === 'list' ? Response.json(await store.list(key)) : action === 'delete' ? await store.delete(key) : await store.put(key, bytes!, action === 'trace' ? { contentType: 'application/json; charset=utf-8', ifNoneMatch: '*' } : meta);
    const headers = new Headers(result.headers); headers.set('cache-control', 'private, no-store'); headers.delete('set-cookie');
    return new Response(result.body, { status: result.status, statusText: result.statusText, headers });
  } catch (error) {
    return asciiError(error);
  }
}
