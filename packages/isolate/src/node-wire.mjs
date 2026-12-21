import { AsyncLocalStorage } from 'node:async_hooks';
import { headersOf, pack, unpack } from './wire.mjs';

export const requests = new AsyncLocalStorage();
export const resource = new Map([
  ['CPU_LIMIT_EXCEEDED', 'cpu'],
  ['WALL_TIMEOUT', 'timeout'],
  ['MEMORY_LIMIT_EXCEEDED', 'memory'],
  ['SUBREQUEST_LIMIT_EXCEEDED', 'subrequests'],
]);

// Retain the diagnostic if an application catches the error and returns a generic 500.
export function limitError(code, message, status = 500, details) {
  const error = Object.assign(Error(message), { code, status, details });
  const state = requests.getStore();
  if (state) state.violation ??= error;
  return error;
}

export function failure(error) {
  const { code, details, status, name } = error ?? {};
  return { code, details, status, name, message: error?.message ?? String(error) };
}

export function fromFailure(data) {
  const error = limitError(data.code, data.message, data.status, data.details);
  error.name = data.name ?? 'Error';
  return error;
}

// Reuse the public data contract. Never send functions or mutable shared buffers
// through structured clone, even though worker_threads would allow the latter.
export function packet(value, limit) {
  const bytes = pack(value, limit);
  return typeof bytes === 'string' ? Buffer.from(bytes) : bytes;
}

export function post(port, envelope, body = null) {
  port.postMessage({ ...envelope, body }, body instanceof ReadableStream ? [body] : []);
}

export function respond(port, envelope, value, body = value?.body) {
  if (value instanceof Response) {
    const { status, statusText, headers } = value;
    post(port, { ...envelope, response: { status, statusText, headers: headersOf(headers) } }, body);
  } else {
    post(port, { ...envelope, data: packet(value) });
  }
}

export function result(message) {
  if (message.error) throw fromFailure(message.error);
  return message.response ? new Response(message.body, message.response) : unpack(message.data);
}
