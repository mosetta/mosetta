import { Errors } from '@mosetta/core';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { IPutMeta, IStoreCapability } from '@mosetta/stores';
import {
  VPS_CAP_BODY_TYPE_HEADER,
  VPS_CAP_ETAG_HEADER,
  VPS_CAP_FETCH_HEADERS_HEADER,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_KEY_HEADER,
  VPS_CAP_PUT_META_HEADER,
  capErrorResponse,
} from './edgeRuntimeTypes';
import type { ISecretsBinding, ITelemetryBinding, TCapabilityKind } from './edgeRuntimeTypes';
import { VpsRuntimeError } from './errors';
import { decodeRpcValue, encodeRpcValue } from './vpsEncoding';

async function handleStore(store: IStoreCapability, op: string, request: Request): Promise<Response> {
  const key = request.headers.get(VPS_CAP_KEY_HEADER) ?? '';
  if (op === 'get') return store.get(key);
  if (op === 'conditionalGet') {
    return store.conditionalGet(key, request.headers.get(VPS_CAP_ETAG_HEADER));
  }
  if (op === 'list') {
    const listed = await store.list(key);
    return Response.json(listed, { headers: { 'cache-control': 'no-store' } });
  }
  if (op === 'put') {
    const bodyType = request.headers.get(VPS_CAP_BODY_TYPE_HEADER);
    const body: string | Uint8Array = bodyType === 'text'
      ? await request.text()
      : new Uint8Array(await request.arrayBuffer());
    const rawMeta = request.headers.get(VPS_CAP_PUT_META_HEADER);
    const meta = rawMeta ? JSON.parse(rawMeta) as IPutMeta : undefined;
    return store.put(key, body, meta);
  }
  if (op === 'delete') return store.delete(key);
  return capErrorResponse(400, new VpsRuntimeError(`Unknown store capability operation: ${op}`, { status: 400 }));
}

async function handleSecrets(secrets: ISecretsBinding, op: string, request: Request): Promise<Response> {
  if (op !== 'get') {
    return capErrorResponse(400, new VpsRuntimeError(`Unknown secrets capability operation: ${op}`, { status: 400 }));
  }
  const payload = await request.json() as { name?: unknown };
  if (typeof payload?.name !== 'string') {
    return capErrorResponse(400, new VpsRuntimeError('Secrets get requires a string name', { status: 400 }));
  }
  const value = await secrets.get(payload.name);
  return Response.json({ value }, { headers: { 'cache-control': 'no-store' } });
}

async function handleDatabase(db: IDatabaseRpc, op: string, request: Request): Promise<Response> {
  const raw = decodeRpcValue(await request.json()) as Record<string, unknown>;
  if (op === 'query') {
    if (typeof raw.sql !== 'string' || !Array.isArray(raw.params)) {
      return capErrorResponse(400, new VpsRuntimeError('Database query requires sql and params', { status: 400 }));
    }
    const result = await db.query(raw.sql, raw.params);
    return Response.json(encodeRpcValue(result), { headers: { 'cache-control': 'no-store' } });
  }
  if (op === 'batch') {
    if (!Array.isArray(raw.statements)) {
      return capErrorResponse(400, new VpsRuntimeError('Database batch requires statements array', { status: 400 }));
    }
    const result = await db.batch(raw.statements as readonly IDatabaseStatement[]);
    return Response.json(encodeRpcValue(result), { headers: { 'cache-control': 'no-store' } });
  }
  if (op === 'migrate') {
    if (!Array.isArray(raw.migrations)) {
      return capErrorResponse(400, new VpsRuntimeError('Database migrate requires migrations array', { status: 400 }));
    }
    const result = await db.migrate(raw.migrations as readonly IMigration[]);
    return Response.json(result, { headers: { 'cache-control': 'no-store' } });
  }
  return capErrorResponse(400, new VpsRuntimeError(`Unknown database capability operation: ${op}`, { status: 400 }));
}

async function handleFetch(fetcher: ICallerFetch, op: string, request: Request): Promise<Response> {
  if (op !== 'fetch') {
    return capErrorResponse(400, new VpsRuntimeError(`Unknown fetch capability operation: ${op}`, { status: 400 }));
  }
  const method = request.headers.get(VPS_CAP_FETCH_METHOD_HEADER) || 'GET';
  const targetUrl = request.headers.get(VPS_CAP_FETCH_URL_HEADER) || '';
  if (!targetUrl) {
    return capErrorResponse(400, new VpsRuntimeError('Fetch capability call missing target URL', { status: 400 }));
  }
  const rawHeaders = request.headers.get(VPS_CAP_FETCH_HEADERS_HEADER);
  const headers = new Headers();
  if (rawHeaders) {
    const entries = JSON.parse(rawHeaders) as readonly [string, string][];
    for (const [k, v] of entries) {
      headers.append(k, v);
    }
  }
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const body = hasBody ? await request.arrayBuffer() : undefined;
  const forwarded = new Request(targetUrl, {
    method,
    headers,
    ...(body && body.byteLength > 0 ? { body } : {}),
  });
  return fetcher.fetch(forwarded);
}

async function handleTelemetry(telemetry: ITelemetryBinding, op: string, request: Request): Promise<Response> {
  if (op !== 'emit') {
    return capErrorResponse(400, new VpsRuntimeError(`Unknown telemetry capability operation: ${op}`, { status: 400 }));
  }
  const payload = await request.json() as { events?: unknown };
  if (!Array.isArray(payload?.events)) {
    return capErrorResponse(400, new VpsRuntimeError('Telemetry emit requires an events array', { status: 400 }));
  }
  await telemetry.emit(payload.events);
  return Response.json({ ok: true }, { headers: { 'cache-control': 'no-store' } });
}

/** Dispatches a validated loopback VPS capability invocation to its typed handler. */
export async function dispatchCapabilityCall(input: {
  readonly kind: TCapabilityKind;
  readonly target: unknown;
  readonly op: string;
  readonly request: Request;
}): Promise<Response> {
  try {
    switch (input.kind) {
      case 'store':
        return await handleStore(input.target as IStoreCapability, input.op, input.request);
      case 'secrets':
        return await handleSecrets(input.target as ISecretsBinding, input.op, input.request);
      case 'database':
        return await handleDatabase(input.target as IDatabaseRpc, input.op, input.request);
      case 'fetch':
        return await handleFetch(input.target as ICallerFetch, input.op, input.request);
      case 'telemetry':
        return await handleTelemetry(input.target as ITelemetryBinding, input.op, input.request);
      default:
        return Errors.assertNever(input.kind, 'capability kind');
    }
  } catch (error) {
    return capErrorResponse(400, Errors.toError(error));
  }
}
