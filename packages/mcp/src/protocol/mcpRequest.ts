import { McpProtocolError } from '../errors';

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
export const MAX_BATCH_MESSAGES = 32;
export const MAX_PARALLEL_CALLS = 4;
export class McpRequestTooLarge extends McpProtocolError {
  constructor() {
    super('MCP request exceeds 16 MiB', { status: 413 });
  }
}

export async function readMessages(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > MAX_REQUEST_BYTES) {
    await request.body?.cancel();
    throw new McpRequestTooLarge();
  }
  let bytes = 0;
  const limited = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_REQUEST_BYTES) throw new McpRequestTooLarge();
      controller.enqueue(chunk);
    },
  }));
  return new Response(limited).json();
}
