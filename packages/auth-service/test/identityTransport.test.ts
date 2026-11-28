import { describe, expect, it } from 'vitest';
import type { ICurrentProjectAccess } from '../../identity/src/identity';
import { IdentityRpcTransport } from '../src/consumerEntry';
import type { IIdentityServiceBinding } from '../src/consumerEntry';

function current(accessRevision: unknown): ICurrentProjectAccess {
  return {
    cacheable: true,
    personId: 'alice',
    sessionId: 'session',
    tokenId: 'token',
    audience: 'mosetta:test',
    kind: 'delegated',
    grantId: 'grant',
    projectId: 'project',
    accessRevision: accessRevision as number,
    scopeIds: ['common'],
    may: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }],
    checkedAtMs: 1000,
    expiresAtMs: 2000,
  };
}

describe('Worker RPC access revision boundary', () => {
  it.each([0, 21, Number.MAX_SAFE_INTEGER])('retains revision %s, deadline and delegated floor without coercion', async (revision) => {
    const expected = current(revision);
    const calls: unknown[][] = [];
    const transport = new IdentityRpcTransport({
      current: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve({ ok: true, value: expected });
      },
    } as IIdentityServiceBinding);
    expect(await transport.current('fixture-pass', 'project', { fresh: true })).toEqual(expected);
    expect(calls).toEqual([['fixture-pass', 'project', true]]);
  });

  it.each([undefined, null, -1, 0.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects missing or malformed RPC revision %s', async (revision) => {
    const transport = new IdentityRpcTransport({
      current: () => Promise.resolve({ ok: true, value: current(revision) }),
    } as unknown as IIdentityServiceBinding);
    await expect(transport.current('fixture-pass', 'project', { fresh: false })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
  });
});
