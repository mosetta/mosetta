import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';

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
  return Object.fromEntries(Object.entries(headers).filter(([field]) => !omitted.has(field) && !excluded.has(field) && !field.startsWith('x-mosetta-')));
}

function send(url, options, body) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { agent: false, ...options }, resolve);
    req.once('error', reject);
    req.once('upgrade', (_res, socket) => { socket.destroy(); reject(Error('Unexpected upgrade')); });
    req.end(body);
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
    signal?.throwIfAborted();
    const record = await resolvePublic(url, resolve);
    signal?.throwIfAborted();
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

// One limiter shared by all callers of this host. A streaming socket holds its
// slot until EOF, cancellation or deadline, including the redirect chain.
export function createPublicFetch({ maxActive = 32, timeoutMs = 300_000, transport, resolve } = {}) {
  if (![maxActive, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647))
    throw RangeError('Invalid public fetch limit');
  let active = 0;
  return async request => {
    if (active >= maxActive) return new Response('Public fetch capacity exhausted', { status: 429 });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
    signal.throwIfAborted();
    active++;
    let released = false;
    const release = () => {
      if (!released) active--;
      released = true;
    };
    let response;
    try {
      const headers = headerFields(Object.fromEntries(request.headers));
      headers['accept-encoding'] = 'identity';
      const body = request.body ? await bodyOf(request.body.pipeThrough(new TransformStream(), { signal })) : undefined;
      const result = await fetchExternal(new URL(request.url), {
        method: request.method, headers, body, redirect: request.redirect, signal,
      }, transport, resolve);
      response = result.response;
      response.once('close', release);
      response.once('end', release);
      const status = response.statusCode;
      const empty = request.method === 'HEAD' || [204, 205, 304].includes(status);
      const fields = new Headers();
      for (const [name, value] of Object.entries(headerFields(response.headers))) {
        for (const item of [value].flat()) fields.append(name, item);
      }
      const answer = new Response(empty ? null : Readable.toWeb(response, { strategy: { highWaterMark: 1 } }), { status, headers: fields });
      if (empty) response.destroy();
      Object.defineProperties(answer, {
        url: { value: result.url.href },
        redirected: { value: result.url.href !== request.url },
      });
      return answer;
    } catch (error) {
      response?.destroy();
      release();
      signal.throwIfAborted();
      if (error instanceof RangeError) return new Response('Public request too large', { status: 413 });
      throw new DOMException('Public fetch unavailable', 'NetworkError');
    }
  };
}
