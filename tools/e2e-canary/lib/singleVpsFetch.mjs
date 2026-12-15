import http from 'node:http';
import { Readable } from 'node:stream';

/**
 * Emulate TLS termination in front of one loopback-only Docker port. Cookies,
 * redirects, signed upload paths and Host still use the logical HTTPS origins.
 * There is no DNS lookup or fallback to a remote host, even for a bad redirect.
 */
export function singleVpsFetch(frontOrigin, portText) {
  const port = Number(portText);
  if (!/^\d+$/.test(portText ?? '') || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('E2E_VPS_HTTP_PORT must be the published HTTP port of the local test container');
  }
  const front = new URL(frontOrigin);
  if (front.protocol !== 'https:' || front.origin !== frontOrigin || front.port) {
    throw new Error('Expected a logical HTTPS origin with no port');
  }
  return async (url, { method = 'GET', headers, body, signal, redirect = 'manual' } = {}) => {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.port || target.username || target.password
      || (target.hostname !== front.hostname && !target.hostname.endsWith('.' + front.hostname))) {
      throw new Error('Unexpected origin for single-vps: ' + target.origin);
    }
    if (redirect !== 'manual') throw new Error('single-vps requires manual redirect handling');
    const outgoing = new Headers(headers);
    outgoing.set('host', target.host);
    outgoing.set('x-forwarded-proto', 'https');
    outgoing.set('accept-encoding', 'identity');
    const response = await new Promise((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1', port, path: target.pathname + target.search,
        method, signal, headers: Object.fromEntries(outgoing),
      }, resolve);
      request.on('error', reject);
      request.end(body);
    });
    const incoming = new Headers();
    for (const [name, values] of Object.entries(response.headersDistinct)) {
      for (const value of values) incoming.append(name, value);
    }
    const status = response.statusCode;
    const empty = method === 'HEAD' || [204, 205, 304].includes(status);
    if (empty) response.resume();
    return new Response(empty ? null : Readable.toWeb(response), { status, headers: incoming });
  };
}
