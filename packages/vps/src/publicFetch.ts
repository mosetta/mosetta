import { VpsConfigError } from './errors';

// Kept self-contained: the same function is embedded in the generated Deno isolate guard.
export async function fetchThroughGateway(transport: typeof fetch, endpoint: string, request: Request): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set('x-mosetta-egress-url', request.url);
  headers.set('x-mosetta-egress-redirect', request.redirect);
  const response = await transport(endpoint, {
    method: request.method, headers, body: request.body, signal: request.signal, redirect: 'manual', ...{ duplex: 'half' },
  });
  const url = response.headers.get('x-mosetta-egress-url');
  if (!url || response.headers.has('x-mosetta-egress-error')) {
    await response.body?.cancel();
    throw new DOMException('Public fetch unavailable', 'NetworkError');
  }
  const outgoing = new Headers(response.headers);
  outgoing.delete('x-mosetta-egress-url');
  const result = new Response(response.body, { status: response.status, statusText: response.statusText, headers: outgoing });
  Object.defineProperties(result, { url: { value: url }, redirected: { value: url !== request.url } });
  return result;
}

export const EGRESS_HOST = 'public-egress';
export const DEFAULT_EGRESS_PORT = 9001;

export function egressPort(raw: string | undefined, mainPort: number): number {
  const port = raw ? Number(raw) : DEFAULT_EGRESS_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === mainPort) throw new VpsConfigError('Public egress requires a dedicated port');
  return port;
}
