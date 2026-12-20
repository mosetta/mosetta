// Guest entry point for WorkerdLoader's in-memory module graph. Only the host
// supplies ctx.props; an arbitrary HTTP request must never select RPC dispatch.
import * as guest from './source.js';
import { PacketWriter, PacketLimitError, decode, unpack } from './wire.js';

function failure(message, status) {
  return new Response(message, { status });
}

async function invoke(request, { maxBytes, input, bindings }) {
  const receiver = Object.keys(bindings).length ? { bindings } : undefined;
  const calls =
    input === null
      ? unpack(new Uint8Array(await request.arrayBuffer()), maxBytes, true)
      : JSON.parse(input).map(decode);
  const results = new PacketWriter(maxBytes);
  for (const [index, [name, ...args]] of calls.entries()) {
    if (!Object.hasOwn(guest, name) || typeof guest[name] !== 'function') {
      return failure('Unknown function export at index ' + index + ': ' + name.slice(0, 120), 400);
    }
    try {
      const fn = guest[name];
      results.push(await Reflect.apply(fn, receiver, args));
    } catch (error) {
      if (error instanceof PacketLimitError) return failure('RPC response exceeds 1 MiB', 413);
      return failure('Call at index ' + index + ' failed: ' + String(error).slice(0, 512), 422);
    }
  }
  return new Response(results.finish());
}

export default {
  async fetch(request, env, ctx) {
    const operation = Object.hasOwn(ctx.props, 'operation') ? ctx.props.operation : undefined;
    if (operation === 'probe') return new Response(null, { status: 204 });
    if (operation === 'batch') return invoke(request, ctx.props);
    if (typeof guest.fetch === 'function') return guest.fetch(request, env, ctx);
    if (typeof guest.default?.fetch === 'function') return guest.default.fetch(request, env, ctx);
    return failure('No fetch handler exported', 405);
  },
};
