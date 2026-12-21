import { describe, expect, it, onTestFinished } from 'vitest';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { cleanupStatements, retirementStatements } from '../src/http/e2eRetirement';

function fixture() {
  const raw = migrated();
  onTestFinished(() => raw.close());
  const db = d1Like(raw);
  raw.exec(`
    CREATE TABLE e2e_pairs (id TEXT PRIMARY KEY, owner_id TEXT, editor_id TEXT, created_at INTEGER,
      lease TEXT, expires_at INTEGER, retiring TEXT);
    INSERT INTO e2e_pairs VALUES ('a','owner','editor',1,NULL,NULL,'rotate'), ('b','other','active',2,'held',50,NULL);
    INSERT INTO users (id,via,login,created_at)
      SELECT value,'mosetta:e2e-pool',value,'now' FROM json_each('["owner","editor","other","active"]');
    INSERT INTO identities (user_id,issuer,subject,login,created_at) SELECT id,via,id,login,'now' FROM users;
    INSERT INTO identity_sessions(id,person_id,kind,label,created_at,expires_at)
      SELECT id,id,'session','browser',1,2000000000 FROM users;
    INSERT INTO identity_grants(id,person_id,session_id,kind,audience,ceiling,issued_at,expires_at,parent_token_id)
      SELECT id,id,id,'delegated','test','[]',1,2000000000,'parent' FROM users;
    INSERT INTO identity_refresh(hash,session_id) SELECT id,id FROM users;
    INSERT INTO access_tokens(id,hash,user_id,label,created_at,expires_at) SELECT id,id,id,'probe','now','later' FROM users;
    INSERT INTO sign_in_requests(user_code,poll_hash,label,created_at,expires_at,approved_by)
      SELECT id,id,'probe','now','later',id FROM users;
    INSERT INTO identity_codes(hash,mode,client_id,redirect_uri,challenge,person_id,session_id,label,created_at,expires_at)
      SELECT id,'browser','test','https://test/','challenge',id,id,'browser',1,1000 FROM users;
    INSERT INTO identity_authorization_requests(hash,mode,client_id,redirect_uri,challenge,state,label,created_at,expires_at,person_id,session_id,templates)
      SELECT id,'program','test','https://test/','challenge','state','program',1,1000,id,id,'[]' FROM users;
  `);
  return { db, raw, count: (table: string) => raw.prepare('SELECT count(*) AS n FROM ' + table).get()!.n };
}

describe('stage test account cleanup', () => {
  it('ends both session families, clears pending approvals and preserves unrelated credentials', async () => {
    const { db, raw, count } = fixture();
    raw.exec('UPDATE identity_sessions SET dismissed_at=12 WHERE id=\'owner\'');
    await db.batch(cleanupStatements(db, 'release-mismatch'));
    expect(count('identity_refresh')).toBe(4);
    await db.batch(cleanupStatements(db, 'rotate'));
    await db.batch(cleanupStatements(db, 'rotate'));
    for (const table of ['identity_refresh', 'identity_codes', 'identity_authorization_requests', 'access_tokens', 'sign_in_requests']) {
      expect(count(table), table).toBe(2);
    }
    for (const table of ['identity_grants', 'identity_sessions']) {
      expect(raw.prepare('SELECT person_id FROM ' + table + ' WHERE revoked_at IS NULL ORDER BY person_id').all())
        .toEqual([{ person_id: 'active' }, { person_id: 'other' }]);
    }
    expect(count('identities')).toBe(4);
    expect(count('users')).toBe(4);
  });

  it('deletes only idle synthetic records and cascades unreferenced sessions', async () => {
    const { db, raw, count } = fixture();
    await db.batch(retirementStatements(db, 'rotate'));
    expect(raw.prepare('SELECT id FROM users ORDER BY id').all()).toEqual([{ id: 'active' }, { id: 'other' }]);
    expect(count('identities')).toBe(2);
    expect(count('identity_sessions')).toBe(2);
    expect(count('identity_grants')).toBe(2);
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('anonymizes only the actor retained by a project creation, removing the unused peer', async () => {
    const { db, raw, count } = fixture();
    raw.exec(`
      INSERT INTO project_creations(id,request_id,person_id,project_id,template_project_id,request_digest,
        request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,
        nonce,state,created_at_ms)
        VALUES ('creation','request','owner','site','template','digest','{}','{}','{}','source',1,'{}','{}','nonce','completed',1);
    `);
    await db.batch(retirementStatements(db, 'rotate'));
    expect(raw.prepare('SELECT person_id FROM project_creations').get()!.person_id).toBe('owner');
    expect(raw.prepare('SELECT id FROM users ORDER BY id').all()).toEqual([{ id: 'active' }, { id: 'other' }, { id: 'owner' }]);
    expect(count('identities')).toBe(2);
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('keeps immutable invitation evidence but removes login and authority', async () => {
    const { db, raw, count } = fixture();
    raw.exec(`
      INSERT INTO projects(id,subdomain,namespace,status,mode,storage_prefix,created_at)
        VALUES ('site','site','site','deleted','shared','site/','now');
      INSERT INTO project_invitations(id,project_id,secret_hash,issuer_id,issuer_session_id,issuer_grant_id,
        role_ids,ceiling,origin_json,created_at_ms,expires_at_ms,state,accepted_by,changed_by,changed_at_ms)
        VALUES ('invite','site',hex(zeroblob(32)),'owner','owner','owner','["role"]','[]','{}',1,10,'accepted','editor','editor',5);
    `);
    await db.batch(retirementStatements(db, 'rotate'));
    expect(count('projects')).toBe(1);
    expect(count('project_invitations')).toBe(1);
    expect(count('identities')).toBe(2);
    expect(raw.prepare('SELECT count(*) AS n FROM users WHERE via=\'mosetta:e2e-retired\' AND login=\'retired\' AND project_limit=0').get()!.n).toBe(2);
    expect(raw.prepare('SELECT revoked_at FROM identity_sessions WHERE id=\'owner\'').get()!.revoked_at).toBeGreaterThan(0);
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it.each([
    'UPDATE users SET via=\'oidc\' WHERE id=\'owner\'',
    'UPDATE identities SET issuer=\'oidc\' WHERE user_id=\'owner\'',
    'UPDATE identities SET subject=NULL WHERE user_id=\'editor\'',
    'INSERT INTO identities VALUES (\'editor\',\'oidc\',\'human\',\'editor\',\'now\',NULL)',
    'INSERT INTO github_installations VALUES (\'owner\',1,\'test\',\'now\')',
    'INSERT INTO identity_bootstrap VALUES (\'oidc\',\'test\',\'external\',\'editor\',\'now\',NULL,NULL)',
    'UPDATE e2e_pairs SET owner_id=\'active\' WHERE id=\'a\'',
    'UPDATE e2e_pairs SET editor_id=\'owner\' WHERE id=\'a\'',
    'UPDATE e2e_pairs SET retiring=\'rotate\' WHERE id=\'b\'',
  ])('rolls back the entire rotation when a marked pair is unsafe (%s)', async (change) => {
    const { db, raw, count } = fixture();
    raw.exec(change);
    await expect(db.batch([
      db.prepare('UPDATE e2e_pairs SET created_at=42'),
      ...retirementStatements(db, 'rotate'),
    ])).rejects.toThrow('NOT NULL');
    expect(count('users')).toBe(4);
    expect(count('identity_refresh')).toBe(4);
    expect(raw.prepare('SELECT created_at FROM e2e_pairs WHERE id=\'a\'').get()!.created_at).toBe(1);
  });
});
