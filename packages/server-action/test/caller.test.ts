// The caller: what the host vouches for, handed inward in one header as JSON — the host's own
// words, passed through whole. Absent, malformed or not an object → null.
import { describe, expect, it } from 'vitest';
import { HostContextCodec } from '../src/core/core';

describe('HostContextCodec.parseCaller', () => {
  it('passes the host\'s words through whole, and nothing that is not an object', () => {
    expect(HostContextCodec.parseCaller(JSON.stringify({ id: 'u_octocat', via: 'github', login: 'octocat', may: [{ permission: 'content.*' }], tenant: 't-1' })))
      .toEqual({ id: 'u_octocat', via: 'github', login: 'octocat', may: [{ permission: 'content.*' }], tenant: 't-1' });
    expect(HostContextCodec.parseCaller(JSON.stringify({ sub: 'user-42', groups: ['moderators'] })), 'another host, another model').toEqual({ sub: 'user-42', groups: ['moderators'] });
    for (const bad of [null, undefined, '', 'not json', '"octocat"', '[1]', 'null', '42']) {
      expect(HostContextCodec.parseCaller(bad), String(bad)).toBeNull();
    }
  });
});
