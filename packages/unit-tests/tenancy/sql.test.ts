// The SQL adapter against a REAL SQLite (node:sqlite) with the real migrations — D1 is SQLite,
// so this runs the very statements production runs (./sqlite.ts gives node:sqlite the D1-shaped API).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqlAccess, SqlGithubInstallations, SqlRegistry } from '../../tenancy/src/tenancy';
import { describeAccessContract } from './accessContract';
import { describeRegistryContract, steppingClock } from './registryContract';
import { d1Like, migrated, migrations } from './sqlite';

describeRegistryContract('SqlRegistry over SQLite', () => new SqlRegistry(d1Like(migrated()), steppingClock()));
describeAccessContract('SqlAccess over SQLite', async () => {
  const db = d1Like(migrated());
  const registry = new SqlRegistry(db, steppingClock());
  return { access: new SqlAccess(db, steppingClock()), alice: await registry.personAt('github', 'Alice'), bob: await registry.personAt('github', 'bob') };
});

describe('people by the platform\'s own id — what the registry held by login is carried over', () => {
  const BY_ID = '0014_people_by_id.sql';

  it('everybody named anywhere is a person with an id; memberships, tokens and installations name it; the first sign-in under the login is theirs', async () => {
    const raw = migrated(BY_ID);
    raw.exec(`
      INSERT INTO users (via, login, project_limit, created_at) VALUES ('github', 'alice', 3, '2026-09-01T00:00:00.000Z');
      INSERT INTO projects (id, subdomain, namespace, status, mode, storage_prefix, created_at) VALUES ('p1', 'acme', 'acme', 'active', 'shared', 'projects/p1/', '2026-09-02T00:00:00.000Z');
      INSERT INTO members (project_id, via, login, role) VALUES ('p1', 'github', 'alice', 'owner'), ('p1', 'github', 'bob', 'editor');
      INSERT INTO access_tokens (id, hash, via, login, label, created_at, expires_at, scope) VALUES
        ('t1', 'h1', 'github', 'alice', 'CLI', '2026-09-03T00:00:00.000Z', '2099-01-01T00:00:00.000Z', NULL),
        ('t2', 'h2', 'github', 'carol', 'CI', '2026-09-03T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'palette:acme');
      INSERT INTO github_installations (via, login, installation_id, account, created_at) VALUES ('github', 'bob', 7, 'bob', '2026-09-04T00:00:00.000Z');
      INSERT INTO sign_in_requests (user_code, poll_hash, label, created_at, expires_at) VALUES ('BCDF-GHJK', 'p', 'CLI', '2026-09-05T00:00:00.000Z', '2099-01-01T00:00:00.000Z');
    `);
    // this step, and those after it
    for (const file of fs.readdirSync(migrations).filter((f) => f.endsWith('.sql') && f >= BY_ID).sort()) raw.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
    const db = d1Like(raw);
    const registry = new SqlRegistry(db, steppingClock());
    const access = new SqlAccess(db, steppingClock());

    const members = await registry.members('p1');
    expect(members.map((m) => [m.user.login, m.roleId])).toEqual([['alice', 'owner'], ['bob', 'editor']]);
    const [alice, bob] = members.map((m) => m.user);
    expect(alice.id).toMatch(/^u_[0-9a-f]{32}$/);
    expect(new Set(members.map((m) => m.user.id)).size, 'an id each').toBe(2);
    expect(await registry.user(alice), 'a limit set before stays hers').toMatchObject({ login: 'alice', projectLimit: 3, createdAt: '2026-09-01T00:00:00.000Z' });
    expect(await registry.user(bob), 'nobody set his').toMatchObject({ login: 'bob', projectLimit: null });
    expect((await registry.listFor(alice)).map((m) => m.project.subdomain)).toEqual(['acme']);

    expect(await access.tokenByHash('h1')).toMatchObject({ id: 't1', user: alice, label: 'CLI' });
    const carols = await access.tokenByHash('h2');
    expect(carols, 'named by a token alone — a person all the same').toMatchObject({ user: { via: 'github', login: 'carol' }, scope: 'palette:acme' });
    expect((await new SqlGithubInstallations(db).list(bob)).map((i) => i.installationId)).toEqual([7]);
    expect(await access.signInRequest('BCDF-GHJK', '2026-09-05T00:01:00.000Z'), 'an open request is asked again').toBeNull();

    // the first sign-in under a login kept from before is that person — by the provider's id from then on
    const came = await registry.signIn({ issuer: 'github', subject: '583231', login: 'Alice' });
    expect(came.id).toBe(alice.id);
    expect((await registry.signIn({ issuer: 'github', subject: '583231', login: 'alice-smith' })).id, 'renamed, still her').toBe(alice.id);
    expect((await registry.signIn({ issuer: 'github', subject: '777', login: 'alice' })).id, 'her old login is no way in').not.toBe(alice.id);
    expect((await registry.members('p1')).map((m) => m.user.login)).toEqual(['alice-smith', 'bob']);
  });
});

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
