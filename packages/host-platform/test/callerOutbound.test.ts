import { describe, expect, it } from 'vitest';
import { callerOutboundRequest, callerOutboundThrough } from '../src/host';
import type { ICallerOutboundProps } from '../src/host';

const props = (): ICallerOutboundProps => ({
  credential: 'header.payload.signature',
  expiresAtMs: 2000,
  destinations: [{
    origin: 'https://site.test',
    paths: [
      { path: '/api/server-action', prefix: true, methods: ['POST'] },
      { path: '/__mosetta__/tools', methods: ['GET'] },
    ],
  }],
});

describe('private caller callback admission', () => {
  it('allows only configured origins, path segments and methods', () => {
    for (const [url, method] of [
      ['https://outside.test/api/server-action/tile/save', 'POST'],
      ['https://site.test/api/server-actionish/tile/save', 'POST'],
      ['https://site.test/api/server-action/../secrets', 'POST'],
      ['https://site.test/api/server-action/tile/save', 'GET'],
      ['https://site.test/__mosetta__/tools/nested', 'GET'],
      ['https://site.test/__mosetta__/tools#fragment', 'GET'],
    ]) {
      expect(() => callerOutboundRequest(new Request(url, { method }), props(), 1000)).toThrowError(expect.objectContaining({ status: 403 }));
    }
    expect(callerOutboundRequest(new Request('https://site.test/api/server-action/tile/save', { method: 'POST' }), props(), 1000)).toBeInstanceOf(Request);
    expect(callerOutboundRequest(new Request('https://site.test/__mosetta__/tools'), props(), 1000)).toBeInstanceOf(Request);
  });

  it('refuses replacement credentials and removes asserted host authority before forwarding', async () => {
    for (const name of ['authorization', 'cookie']) {
      const headers = new Headers([[name, '']]);
      expect(() => callerOutboundRequest(new Request('https://site.test/__mosetta__/tools', { headers }), props(), 1000))
        .toThrowError(expect.objectContaining({ status: 403 }));
    }
    const inward = callerOutboundRequest(new Request('https://site.test/api/server-action/tile/save', {
      method: 'POST',
      body: 'intact',
      headers: {
        'content-type': 'text/plain',
        'x-mosetta-identity': 'forged owner',
        'x-mosetta-project-access': 'forged scopes',
        'x-mosetta-vouched': 'forged person',
        'x-mosetta-service-site': 'forged callback',
        'x-mosetta-block-given': 'forged settings',
        'x-mosetta-service-call': 'forged service',
      },
    }), props(), 1000);
    expect(inward).toBeInstanceOf(Request);
    if (!(inward instanceof Request)) throw new Error('expected a private request');
    expect([...inward.headers.keys()]).toEqual(['authorization', 'content-type']);
    expect(inward.headers.get('authorization')).toBe('Bearer header.payload.signature');
    expect(inward.redirect).toBe('manual');
    expect(await inward.text()).toBe('intact');
  });

  it('does not extend the original credential deadline and never adds authority to an anonymous callback', () => {
    expect(() => callerOutboundRequest(new Request('https://site.test/__mosetta__/tools'), props(), 2000))
      .toThrowError(expect.objectContaining({ status: 401 }));
    const anonymous = callerOutboundRequest(
      new Request('https://site.test/__mosetta__/tools'),
      { ...props(), credential: null, expiresAtMs: null },
      4000,
    );
    expect(anonymous).toBeInstanceOf(Request);
    if (!(anonymous instanceof Request)) throw new Error('expected a private request');
    expect(anonymous.headers.has('authorization')).toBe(false);
  });

  it('keeps network admission metadata fixed by the host rather than the calling module', () => {
    const request = new Request('https://site.test/__mosetta__/tools', { headers: { 'cf-connecting-ip': '192.0.2.99' } });
    const bound = callerOutboundRequest(request, { ...props(), clientAddress: '192.0.2.1' }, 1000);
    if (!(bound instanceof Request)) throw new Error('expected a private request');
    expect(bound.headers.get('cf-connecting-ip')).toBe('192.0.2.1');
    const absent = callerOutboundRequest(request, props(), 1000);
    if (!(absent instanceof Request)) throw new Error('expected a private request');
    expect(absent.headers.has('cf-connecting-ip')).toBe(false);
  });

  it('rejects ambiguous configuration and returns no capability without a private entrypoint', () => {
    expect(callerOutboundThrough(undefined, props())).toBeNull();
    for (const bad of [
      { ...props(), credential: 'mst_legacy' },
      { ...props(), credential: null },
      { ...props(), expiresAtMs: null },
      { ...props(), destinations: [{ origin: 'https://site.test/', paths: [{ path: '/', methods: ['GET'] }] }] },
      { ...props(), destinations: [{ origin: 'https://site.test', paths: [{ path: '//outside.test/', methods: ['GET'] }] }] },
      { ...props(), destinations: [{ origin: 'https://site.test', paths: [{ path: '/tools?query=1', methods: ['GET'] }] }] },
    ]) {
      expect(() => callerOutboundThrough(undefined, bad)).toThrowError(expect.objectContaining({ status: 500 }));
    }
  });
});
