// Guest entry point for WorkerdLoader's in-memory module graph. Only the host
// supplies ctx.props; an arbitrary HTTP request must never select RPC dispatch.
import * as guest from './source.js';
import { decode, encode } from './wire.js';

function failure(message, status) {
  return new Response(message, { status });
}

async function invoke(request, maxBytes) {
  const calls = await request.json();
  const encoder = new TextEncoder();
  let size = 2; // The surrounding array brackets.
  const results = [];
  for (const [index, call] of calls.entries()) {
    const [name, ...args] = decode(call);
    if (!Object.hasOwn(guest, name) || typeof guest[name] !== 'function') {
      return failure('Unknown function export at index ' + index + ': ' + name.slice(0, 120), 400);
    }
    try {
      const fn = guest[name];
      const text = JSON.stringify(encode(await fn(...args)));
      size += (index ? 1 : 0) + encoder.encode(text).byteLength;
      if (size > maxBytes) return failure('RPC response exceeds 1 MiB', 413);
      results.push(text);
    } catch (error) {
      return failure('Call at index ' + index + ' failed: ' + String(error).slice(0, 512), 422);
    }
  }
  return new Response('[' + results.join(',') + ']');
}

export default {
  async fetch(request, env, ctx) {
    const operation = Object.hasOwn(ctx.props, 'operation') ? ctx.props.operation : undefined;
    if (operation === 'probe') return new Response(null, { status: 204 });
    if (operation === 'batch') return invoke(request, ctx.props.maxBytes);
    if (typeof guest.fetch === 'function') return guest.fetch(request, env, ctx);
    if (typeof guest.default?.fetch === 'function') return guest.default.fetch(request, env, ctx);
    return failure('No fetch handler exported', 405);
  },
};
