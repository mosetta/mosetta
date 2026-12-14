import { Errors } from '@mosetta/core';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IDatabaseRpc, IDatabaseStatement, IMigration, ITelemetryRpc } from '@mosetta/server-action/server';
import type { IPutMeta, IStoreCapability } from '@mosetta/stores';
import { DevIsolateError } from './errors';
import {
  classifyCapability,
  NULL_BODY_STATUSES,
  serializeResponseForCap,
} from './isolateProtocol';
import type {
  ISecretsBinding,
  IWarmIsolate,
  IWorkerCapReqMsg,
} from './isolateProtocol';

async function executeStoreCapability(
  store: IStoreCapability,
  op: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const key = typeof args.key === 'string' ? args.key : '';
  if (op === 'get') return serializeResponseForCap(await store.get(key));
  if (op === 'conditionalGet') {
    const etag = typeof args.etag === 'string' ? args.etag : null;
    return serializeResponseForCap(await store.conditionalGet(key, etag));
  }
  if (op === 'list') {
    const prefix = typeof args.prefix === 'string' ? args.prefix : '';
    return store.list(prefix);
  }
  if (op === 'put') {
    const body = args.isText === true
      ? (typeof args.body === 'string' ? args.body : '')
      : args.body instanceof Uint8Array
        ? args.body
        : new Uint8Array();
    const meta = args.meta && typeof args.meta === 'object' ? args.meta as IPutMeta : undefined;
    return serializeResponseForCap(await store.put(key, body, meta));
  }
  if (op === 'delete') return serializeResponseForCap(await store.delete(key));
  throw new DevIsolateError('ISOLATE_CAPABILITY_ERROR', `Unknown store capability operation: ${op}`);
}

async function executeSecretsCapability(
  secrets: ISecretsBinding,
  op: string,
  args: Record<string, unknown>,
): Promise<string | null> {
  if (op !== 'get') {
    throw new DevIsolateError('ISOLATE_CAPABILITY_ERROR', `Unknown secrets capability operation: ${op}`);
  }
  if (typeof args.name !== 'string') {
    throw new DevIsolateError('ISOLATE_CAPABILITY_ERROR', 'Secrets get requires a string name');
  }
  return secrets.get(args.name);
}

function executeDatabaseCapability(
  db: IDatabaseRpc,
  op: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (op === 'query') {
    if (typeof args.sql !== 'string' || !Array.isArray(args.params)) {
      return Promise.reject(new DevIsolateError('ISOLATE_CAPABILITY_ERROR', 'Database query requires sql and params'));
    }
    return db.query(args.sql, args.params);
  }
  if (op === 'batch') {
    if (!Array.isArray(args.statements)) {
      return Promise.reject(new DevIsolateError('ISOLATE_CAPABILITY_ERROR', 'Database batch requires statements array'));
    }
    return db.batch(args.statements as readonly IDatabaseStatement[]);
  }
  if (op === 'migrate') {
    if (!Array.isArray(args.migrations)) {
      return Promise.reject(new DevIsolateError('ISOLATE_CAPABILITY_ERROR', 'Database migrate requires migrations array'));
    }
    return db.migrate(args.migrations as readonly IMigration[]);
  }
  return Promise.reject(new DevIsolateError('ISOLATE_CAPABILITY_ERROR', `Unknown database capability operation: ${op}`));
}

function buildForwardedFetchRequest(args: Record<string, unknown>): Request {
  const method = typeof args.method === 'string' ? args.method : 'GET';
  const url = typeof args.url === 'string' ? args.url : '';
  if (!url) {
    throw new DevIsolateError('ISOLATE_CAPABILITY_ERROR', 'Fetch capability call missing target URL');
  }
  const headers = new Headers();
  if (Array.isArray(args.headers)) {
    for (const entry of args.headers) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
        headers.append(entry[0], entry[1]);
      }
    }
  }
  const body = args.body instanceof Uint8Array && method !== 'GET' && method !== 'HEAD'
    ? new Uint8Array(args.body)
    : undefined;
  return new Request(url, { method, headers, ...(body ? { body } : {}) });
}

async function pumpFetchStream(
  isolate: IWarmIsolate,
  capId: number,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = body.getReader();
  isolate.capStreamReaders.set(capId, reader);
  try {
    while (!isolate.dead) {
      const next = await reader.read();
      if (isolate.dead) break;
      if (next.done) {
        isolate.worker.postMessage({ type: 'cap-res-end', capId });
        break;
      }
      isolate.worker.postMessage({ type: 'cap-res-chunk', capId, chunk: next.value });
    }
  } catch (error) {
    const normalized = Errors.toError(error);
    if (!isolate.dead) {
      isolate.worker.postMessage({ type: 'cap-res-err', capId, message: normalized.message });
    }
  } finally {
    isolate.capStreamReaders.delete(capId);
  }
}

async function executeFetchCapability(
  isolate: IWarmIsolate,
  capId: number,
  options: { readonly fetcher: ICallerFetch; readonly args: Record<string, unknown> },
): Promise<void> {
  const forwarded = buildForwardedFetchRequest(options.args);
  const response = await options.fetcher.fetch(forwarded);
  if (isolate.dead) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  const isNullBody = NULL_BODY_STATUSES.has(response.status) || response.body === null;
  isolate.worker.postMessage({
    type: 'cap-res-head',
    capId,
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers.entries()],
    hasBody: !isNullBody,
  });
  if (!isNullBody) {
    await pumpFetchStream(isolate, capId, response.body);
  }
}

function postCapError(isolate: IWarmIsolate, capId: number, error: unknown): void {
  if (isolate.dead) return;
  const normalized = Errors.toError(error);
  isolate.worker.postMessage({
    type: 'cap-res',
    capId,
    ok: false,
    error: { name: normalized.name, message: normalized.message },
  });
}

function postCapValue(isolate: IWarmIsolate, capId: number, value: unknown): void {
  if (!isolate.dead) {
    isolate.worker.postMessage({ type: 'cap-res', capId, ok: true, value });
  }
}

async function emitBatch(target: ITelemetryRpc, msg: IWorkerCapReqMsg): Promise<void> {
  const { events } = msg.args;
  if (msg.op !== 'emit' || !Array.isArray(events)) {
    throw new DevIsolateError('ISOLATE_CAPABILITY_ERROR', 'Expected an event batch');
  }
  // The host grant applies tenant, trace, tile identity and event sanitization.
  await target.emit(events as ITelemetryEvent[]);
}

/** Dispatches a capability RPC message from a worker isolate to the host binding. */
export async function handleCapabilityRpc(isolate: IWarmIsolate, msg: IWorkerCapReqMsg): Promise<void> {
  try {
    if (msg.binding === '__GLOBAL_OUTBOUND__') {
      if (!isolate.globalOutbound) {
        postCapError(isolate, msg.capId, new DevIsolateError('ISOLATE_CAPABILITY_ERROR', 'globalOutbound is not configured on this isolate'));
        return;
      }
      await executeFetchCapability(isolate, msg.capId, { fetcher: isolate.globalOutbound, args: msg.args });
      return;
    }

    const pending = msg.reqId !== null ? isolate.pending.get(msg.reqId) : undefined;
    if (!pending) {
      postCapError(isolate, msg.capId, new DevIsolateError('ISOLATE_CAPABILITY_ERROR', 'Capability request has no active request context'));
      return;
    }

    const target = pending.bindings[msg.binding];
    const kind = classifyCapability(msg.binding, target);
    if (!kind || kind !== msg.kind || !target) {
      postCapError(isolate, msg.capId, new DevIsolateError('ISOLATE_CAPABILITY_ERROR', `Capability "${msg.binding}" is not granted`));
      return;
    }

    if (kind === 'store') {
      postCapValue(isolate, msg.capId, await executeStoreCapability(target as IStoreCapability, msg.op, msg.args));
      return;
    }
    if (kind === 'secrets') {
      postCapValue(isolate, msg.capId, await executeSecretsCapability(target as ISecretsBinding, msg.op, msg.args));
      return;
    }
    if (kind === 'telemetry') {
      await emitBatch(target as ITelemetryRpc, msg);
      postCapValue(isolate, msg.capId, null);
      return;
    }
    if (kind === 'database') {
      postCapValue(isolate, msg.capId, await executeDatabaseCapability(target as IDatabaseRpc, msg.op, msg.args));
      return;
    }
    await executeFetchCapability(isolate, msg.capId, { fetcher: target as ICallerFetch, args: msg.args });
  } catch (error) {
    // fallback: forward normalized capability error back to the worker isolate over IPC.
    postCapError(isolate, msg.capId, error);
  }
}
