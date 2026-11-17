import { afterEach, describe, expect, it } from 'vitest';
import { SqlIdentityBootstrap } from '../../tenancy/src/identity/sqlBootstrap';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlRegistry } from '../../tenancy/src/sql';
import { d1Like, migrated } from './sqlite';
import type { ISqlDatabase } from '../../tenancy/src/sql';

const issuer = 'https://upstream.test';
const identity = (subject = 'user_One', login = 'Renamed display') => ({ issuer, subject, login });
const reference = (subject = '101') => ({ provider: 'github', subject });
const mapping = (subject = '101', personId = 'u_legacy') => ({ issuer, ...reference(subject), personId });
describe('atomic explicit identity bootstrap over SQLite', () => {
  const databases: ReturnType<typeof migrated>[] = [];
  afterEach(() => {
    for (const db of databases.splice(0)) db.close();
  });
  function setup() {
    const db = migrated('0024');
    databases.push(db);
    db.exec(REGISTRY_MIGRATIONS.find((step) => step.name === '0024_identity_bootstrap')!.sql);
    db.exec('INSERT INTO users (id, via, login, created_at) VALUES (\'u_legacy\', \'test\', \'old-name\', \'2026-01-01\'), (\'u_other\', \'github\', \'other-name\', \'2026-01-01\')');
    db.exec('INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at) VALUES (\'project\', \'project\', \'active\', \'shared\', \'\', \'2026-01-01\'); INSERT INTO project_roles (project_id, id, title, allowances, includes) VALUES (\'project\', \'owner\', \'Owner\', \'[{"permission":"*","scopeId":"*"}]\', \'[]\'); INSERT INTO grants (project_id, user_id, role_id) VALUES (\'project\', \'u_legacy\', \'owner\')');
    const sql = d1Like(db);
    const store = new SqlIdentityBootstrap(sql, () => '2026-02-01T00:00:00.000Z');
    const row = () => db.prepare('SELECT * FROM identity_bootstrap WHERE provider_subject = ?').get('101');
    const identities = () => db.prepare('SELECT user_id, issuer, subject FROM identities WHERE subject IS NOT NULL ORDER BY subject').all();
    return { db, sql, store, row, identities };
  }
  it('adds the exact pair to the explicit migrated person and keeps grants and person count', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    expect(await f.store.bind(identity(), [reference()])).toBe('u_legacy');
    expect(f.row()).toMatchObject({ person_id: 'u_legacy', bound_subject: 'user_One', bound_at: '2026-02-01T00:00:00.000Z' });
    expect(f.identities()).toEqual([{ user_id: 'u_legacy', issuer, subject: 'user_One' }]);
    expect((await new SqlRegistry(f.sql).signIn(identity())).id).toBe('u_legacy');
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 2 });
    expect(f.db.prepare('SELECT project_id, user_id, role_id FROM grants').all()).toEqual([{ project_id: 'project', user_id: 'u_legacy', role_id: 'owner' }]);
  });
  it('is idempotent for the same seed and same exact verified identity, including renamed display fields', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    await f.store.seed([mapping()]);
    await f.store.bind(identity(), [reference()]);
    await f.store.seed([mapping()]);
    expect(await f.store.bind(identity('user_One', 'A completely different name'), [reference()])).toBe('u_legacy');
    expect(f.identities()).toHaveLength(1);
  });
  it('uses neither display login nor a related issuer/provider/subject as a lookup', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    expect(await f.store.bind(identity('user_New', 'old-name'), [reference('999')])).toBeNull();
    expect(await f.store.bind({ ...identity(), issuer: issuer + '/' }, [reference()])).toBeNull();
    expect(await f.store.bind(identity(), [{ provider: 'Github', subject: '101' }])).toBeNull();
    expect(await f.store.bind(identity(), [reference('0101')])).toBeNull();
    expect(f.identities()).toEqual([]);
    expect(f.row()).toMatchObject({ bound_subject: null, bound_at: null });
  });
  it('refuses a subject already bound to a different person without consuming the mapping', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    f.db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (?, ?, ?, ?, ?)').run('u_other', issuer, 'user_One', 'old-name', '2026-01-01');
    await expect(f.store.bind(identity(), [reference()])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.identities()).toEqual([{ user_id: 'u_other', issuer, subject: 'user_One' }]);
    expect(f.row()).toMatchObject({ bound_subject: null, bound_at: null });
  });
  it('consumes a pending mapping when the exact identity already names the intended person', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    f.db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (?, ?, ?, ?, ?)').run('u_legacy', issuer, 'user_One', 'display', '2026-01-01');
    expect(await f.store.bind(identity(), [reference()])).toBe('u_legacy');
    expect(f.identities()).toHaveLength(1);
    expect(f.row()).toMatchObject({ bound_subject: 'user_One' });
  });
  it('does not reuse a consumed stable identity for a second OIDC subject', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    await f.store.bind(identity(), [reference()]);
    await expect(f.store.bind(identity('user_Two'), [reference()])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.identities()).toHaveLength(1);
  });
  it('lets concurrent identical callbacks converge on one pair', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    const second = new SqlIdentityBootstrap(f.sql);
    expect(await Promise.all([f.store.bind(identity(), [reference()]), second.bind(identity(), [reference()])])).toEqual(['u_legacy', 'u_legacy']);
    expect(f.identities()).toHaveLength(1);
  });
  it('lets only one competing subject consume a mapping after both read it pending', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    const second = new SqlIdentityBootstrap(f.sql);
    const outcomes = await Promise.allSettled([f.store.bind(identity(), [reference()]), second.bind(identity('user_Two'), [reference()])]);
    expect(outcomes.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((one) => one.status === 'rejected')).toHaveLength(1);
    expect(f.identities()).toHaveLength(1);
    expect(f.row()).toMatchObject({ bound_subject: f.identities()[0].subject });
  });
  it('rejects multiple matching explicit people instead of choosing or merging them', async () => {
    const f = setup();
    await f.store.seed([mapping(), mapping('202', 'u_other')]);
    await expect(f.store.bind(identity(), [reference(), reference('202')])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.identities()).toEqual([]);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM identity_bootstrap WHERE bound_subject IS NOT NULL').get()).toEqual({ n: 0 });
  });
  it('rolls back both the new pair and consumption if any statement fails', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    const broken: ISqlDatabase = {
      prepare: (sql) => f.sql.prepare(sql),
      batch: (statements) => f.sql.batch([...statements, f.sql.prepare('INSERT INTO no_such_table VALUES (1)')]),
    };
    await expect(new SqlIdentityBootstrap(broken).bind(identity(), [reference()])).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.identities()).toEqual([]);
    expect(f.row()).toMatchObject({ bound_subject: null, bound_at: null });
  });
  it('aborts all seed entries on an unknown person or a conflicting mapping', async () => {
    for (const bad of [mapping('202', 'u_missing'), mapping('101', 'u_other'), mapping('202', 'u_legacy')]) {
      const f = setup();
      await expect(f.store.seed([mapping(), bad])).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM identity_bootstrap').get()).toEqual({ n: 0 });
    }
  });
  it('does not rewrite an existing consumed mapping through operator seed', async () => {
    const f = setup();
    await f.store.seed([mapping()]);
    await f.store.bind(identity(), [reference()]);
    await expect(f.store.seed([mapping('101', 'u_other')])).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.row()).toMatchObject({ person_id: 'u_legacy', bound_subject: 'user_One' });
  });
});
