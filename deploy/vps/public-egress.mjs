// The only network destination available to an untrusted VPS isolate. Public requests connect to
// checked IP addresses. Capability requests have exactly one distinct loopback path and method.
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';

const blocked = new BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(prefix, bits, 'ipv4');
for (const [prefix, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) blocked.addSubnet(prefix, bits, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function publicAddress(ip) {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, 'ipv4');
  return family === 6 && globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
}

export async function resolvePublic(url, resolve = lookup) {
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Public HTTP address required');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = isIP(host);
  if (!family && (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host))) throw new Error('Non-public hostname');
  const records = family ? [{ address: host, family }] : await resolve(host, { all: true, verbatim: true });
  if (!records.length || records.some(({ address }) => !publicAddress(address))) throw new Error('Non-public address');
  return records.find((r) => r.family === 4) ?? records[0];
}

const omitted = new Set(['connection', 'host', 'transfer-encoding', 'content-length', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate']);
function headerFields(headers) {
  const excluded = new Set(String(headers.connection ?? '').toLowerCase().split(',').map((field) => field.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([field]) => !omitted.has(field) && !excluded.has(field) && !field.startsWith('x-mosetta-egress-')));
}

function send(url, options, body) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { agent: false, ...options }, resolve);
    req.once('error', reject);
    if (body && typeof body.pipe === 'function') body.pipe(req);
    else req.end(body);
  });
}

async function bodyOf(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new RangeError('Body too large');
    chunks.push(chunk);
  }
  return size ? Buffer.concat(chunks, size) : undefined;
}

export async function fetchExternal(url, { method, headers, body, redirect, signal }, transport = send, resolve = lookup) {
  for (let hop = 0; hop <= 10; hop++) {
    const record = await resolvePublic(url, resolve);
    // Keep the original URL for Host, TLS SNI and certificate verification. The socket's lookup
    // returns only the approved literal, with no second resolution or pooled connection.
    const options = { method, headers, signal, family: record.family, autoSelectFamily: false,
      lookup: (_host, opts, cb) => opts.all ? cb(null, [record]) : cb(null, record.address, record.family) };
    const response = await transport(url, options, body);
    const status = response.statusCode;
    if (!response.headers.location || ![301, 302, 303, 307, 308].includes(status) || redirect === 'manual') return { response, url };
    response.destroy();
    if (redirect === 'error') throw new Error('Public fetch refused a redirect');
    const next = new URL(response.headers.location, url);
    if (url.origin !== next.origin) {
      delete headers.authorization;
      delete headers.cookie;
      delete headers.cookie2;
    }
    if (([301, 302].includes(status) && method === 'POST') || (status === 303 && method !== 'HEAD')) {
      method = 'GET';
      body = undefined;
      for (const header of ['content-type', 'content-encoding', 'content-language', 'content-location']) delete headers[header];
    }
    url = next;
  }
  throw new Error('Too many redirects');
}

export function egressServer(host = 'edge-runtime') {
  const capPath = '/__mosetta_vps_cap__';
  const upstreamCap = new URL(capPath, 'http://' + host + ':' + (process.env.MAIN_PORT ?? '9000'));
  return http.createServer(async (req, res) => {
    const cancel = new AbortController();
    res.once('close', () => cancel.abort());
    try {
      let response, publicUrl;
      if (req.url === capPath && req.method === 'POST') {
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.startsWith('x-mosetta-vps-cap-') || name === 'content-type'));
        // Preserve the existing loopback-only RPC envelope. The TCP upstream is fixed separately.
        headers.host = '127.0.0.1:' + (process.env.MAIN_PORT ?? '9000');
        response = await send(upstreamCap, { method: 'POST', headers, signal: cancel.signal }, req);
      } else if (req.url === '/fetch' && req.headers['x-mosetta-egress-url']) {
        const target = new URL(String(req.headers['x-mosetta-egress-url']));
        const result = await fetchExternal(target, { method: req.method, headers: headerFields(req.headers),
          body: await bodyOf(req), redirect: req.headers['x-mosetta-egress-redirect'], signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(300_000)]) });
        response = result.response;
        publicUrl = result.url.href;
      } else {
        res.writeHead(404).end();
        return;
      }
      const fields = headerFields(response.headers);
      if (publicUrl) fields['x-mosetta-egress-url'] = publicUrl;
      res.writeHead(response.statusCode, fields);
      await pipeline(response, res);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.writeHead(error instanceof RangeError ? 413 : 502, { 'x-mosetta-egress-error': '1' }).end('Public fetch unavailable');
      else res.destroy();
    }
  });
}

if (import.meta.filename === process.argv[1]) egressServer().listen(Number(process.env.EGRESS_PORT ?? 9001), process.env.EGRESS_HOST ?? '0.0.0.0');
