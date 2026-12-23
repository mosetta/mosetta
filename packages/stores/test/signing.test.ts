import { describe, expect, it, vi } from 'vitest';
import { signRequest, verifyRequest } from '../src/sigv4';

const credentials = { accessKeyId: 'local-store', secretAccessKey: 'fixture-one' };
const url = 'https://storage.example/bucket/projects/alpha/manifest.json?version=1';
const now = new Date('2026-12-22T23:59:59Z');
const input = { method: 'GET', url, credentials, now };

describe('SigV4 signing keys', () => {
  it('keeps the original wire signatures on either side of UTC midnight', async () => {
    const first = await signRequest(input);
    const second = await signRequest({ ...input, now: new Date('2026-12-23T00:00:01Z') });
    expect(first.Authorization).toContain('Signature=a307c5b072e4b73c99a927dc2cd62054fbc96d535f30e31a149dcdf8ba8a4da8');
    expect(second.Authorization).toContain('Signature=6d88504943efc748fdb6c1461106af12377b8e8dfd2e7eb973838ffddfc6ba5d');
  });

  it('checks every request against current credentials even if the access key id stays the same', async () => {
    const before = await signRequest(input);
    const rotated = { ...credentials, secretAccessKey: 'fixture-two' };
    const after = await signRequest({ ...input, credentials: rotated });
    const lookup = () => rotated.secretAccessKey;
    expect(await verifyRequest(new Request(url, { headers: { ...before } }), lookup, now)).toBeNull();
    const request = new Request(url, { headers: { ...after } });
    expect(await verifyRequest(request, lookup, now)).toEqual({ accessKeyId: credentials.accessKeyId });
    expect(await verifyRequest(request, () => null, now)).toBeNull();
    expect(await verifyRequest(new Request(url + '2', { headers: request.headers }), lookup, now)).toBeNull();
  });

  it('reuses only non-extractable keys and derives again after expiry and eviction', async () => {
    const sample = { ...input, credentials: { ...credentials, accessKeyId: 'bounded' } };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now.getTime());
    const imports = vi.spyOn(crypto.subtle, 'importKey');
    try {
      const first = await signRequest(sample);
      expect(imports.mock.calls.length).toBeGreaterThan(0);
      expect(imports.mock.calls.every((call) => call[3] === false)).toBe(true);
      imports.mockClear();
      expect(await signRequest(sample)).toEqual(first);
      expect(imports).not.toHaveBeenCalled();
      clock.mockReturnValue(now.getTime() + 900_000);
      expect(await signRequest(sample)).toEqual(first);
      expect(imports).toHaveBeenCalled();
      for (let i = 0; i < 16; i++) {
        await signRequest({ ...input, credentials: { ...credentials, accessKeyId: 'other-' + i } });
      }
      imports.mockClear();
      expect(await signRequest(sample)).toEqual(first);
      expect(imports).toHaveBeenCalled();
    } finally {
      imports.mockRestore();
      clock.mockRestore();
    }
  });
});
