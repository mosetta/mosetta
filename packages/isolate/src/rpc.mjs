// Private to the Node host. A user-supplied HTTP request can never opt into
// buffering via headers, URL or the presence of a request body.
export class RpcRequest {
  method = 'POST';
  url = 'https://isolate.invalid/';
  headers = new Headers();

  constructor(payload, signal, limit) {
    // Short text rides in the private metadata envelope, bypassing the
    // request body stream. The socket also enforces its own byte threshold.
    const inline = typeof payload === 'string' && payload.length <= 512;
    this.props = { operation: 'batch', maxBytes: limit, input: inline ? payload : null };
    this.body = inline ? null : payload;
    this.signal = signal;
    this.limit = limit;
  }
}

export async function collect(input, limit, message) {
  let total = 0;
  const chunks = [];
  for await (const chunk of input) {
    total += chunk.byteLength;
    if (total > limit) throw RangeError(message);
    chunks.push(chunk);
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}
