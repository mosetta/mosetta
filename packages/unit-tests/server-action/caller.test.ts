// The caller identity: what the trust boundary verified, handed inward in one header as JSON.
// Absent, malformed or nameless → null; a login and a strategy → a caller, with the optional
// email and session token.
import { describe, expect, it } from 'vitest';
import { parseCaller } from '../../server-action/src/core/core';

describe('parseCaller', () => {
  it('reads a verified identity and ignores everything that is not one', () => {
    expect(parseCaller(JSON.stringify({ via: 'github', login: 'octocat', email: 'o@x.y', token: 't.t', extra: 1 })))
      .toEqual({ via: 'github', login: 'octocat', email: 'o@x.y', token: 't.t' });
    expect(parseCaller(JSON.stringify({ via: 'github', login: 'octocat' }))).toEqual({ via: 'github', login: 'octocat' });
    for (const bad of [null, undefined, '', 'not json', '{}', JSON.stringify({ login: '' }), JSON.stringify({ login: 'x' }), JSON.stringify({ via: 'github' })]) {
      expect(parseCaller(bad), String(bad)).toBeNull();
    }
  });
});
