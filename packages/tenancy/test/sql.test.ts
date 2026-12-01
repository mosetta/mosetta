// The SQL adapter against a REAL SQLite (node:sqlite) with the real migrations — D1 is SQLite,
// so this runs the very statements production runs (./sqlite.ts gives node:sqlite the D1-shaped API).
import { describe, expect, it } from 'vitest';
import { SqlGithubInstallations, SqlRegistry } from '../src/tenancy';
import { describeRegistryContract, steppingClock } from './registryContract';
import { d1Like, migrated } from './sqlite';

describeRegistryContract('SqlRegistry over SQLite', () => new SqlRegistry(d1Like(migrated()), steppingClock()));

describe('a person\'s GitHub installations', () => {
  it('kept by the person, whatever they are called', async () => {
    const db = d1Like(migrated());
    const registry = new SqlRegistry(db, steppingClock());
    const alice = await registry.signIn({ issuer: 'github', subject: '1', login: 'alice' });
    const installations = new SqlGithubInstallations(db);
    await installations.add(alice, { installationId: 7, account: 'alice', createdAt: '2026-11-05T10:00:00.000Z' });
    await installations.add(alice, { installationId: 7, account: 'alice-org', createdAt: '2026-11-06T10:00:00.000Z' });
    await registry.signIn({ issuer: 'github', subject: '1', login: 'alice-smith' });
    expect(await installations.list({ id: alice.id })).toEqual([{ installationId: 7, account: 'alice-org', createdAt: '2026-11-05T10:00:00.000Z' }]);
    expect(await installations.list({ id: 'u_nobody' })).toEqual([]);
  });
});
