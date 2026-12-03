import { describe, expect, it, vi } from 'vitest';
import { fetchExternal, publicAddress, resolvePublic } from '../../../deploy/vps/public-egress.mjs';

const publicIp = { address: '93.184.216.34', family: 4 };
const result = (statusCode, location) => ({ statusCode, headers: location ? { location } : {}, destroy: vi.fn() });

describe('public Internet connector', () => {
  it('pins each hop to the checked address, preserves the TLS name, and drops cross-origin credentials', async () => {
    const resolve = vi.fn(async () => [publicIp]);
    const visits = [];
    const transport = async (url, opts) => {
      const ip = await new Promise((ok, fail) => opts.lookup(url.hostname, {}, (err, address) => err ? fail(err) : ok(address)));
      visits.push({ host: url.hostname, ip, auth: opts.headers.authorization });
      return visits.length === 1 ? result(302, 'https://reader.example/article') : result(200);
    };
    const options = { method: 'GET', headers: { authorization: 'fixture' }, redirect: 'follow' };
    const answer = await fetchExternal(new URL('https://publisher.example/'), options, transport, resolve);
    expect(answer.url.href).toBe('https://reader.example/article');
    expect(resolve.mock.calls.map(([host]) => host)).toEqual(['publisher.example', 'reader.example']);
    expect(visits).toEqual([{ host: 'publisher.example', ip: publicIp.address, auth: 'fixture' }, { host: 'reader.example', ip: publicIp.address, auth: undefined }]);
  });

  it('refuses a redirect resolving to a reserved or mixed destination before opening its connection', async () => {
    const resolve = async (host) => host === 'publisher.example' ? [publicIp] : [publicIp, { address: '192.0.2.1', family: 4 }];
    const transport = vi.fn(async () => result(302, 'https://synthetic.example/one'));
    await expect(fetchExternal(new URL('https://publisher.example/'), { method: 'GET', headers: {} }, transport, resolve)).rejects.toThrow('Non-public address');
    expect(transport).toHaveBeenCalledTimes(1);
    for (const address of ['127.0.0.1', '172.20.1.1', '100.64.0.1', '198.18.0.1', '::1', '::ffff:7f00:1', 'fe80::1', 'fd00::1', '2001:db8::1', '64:ff9b::1']) {
      expect(publicAddress(address), address).toBe(false);
    }
    await expect(resolvePublic(new URL('file:///etc/example'), resolve)).rejects.toThrow('Public HTTP address required');
  });
});
