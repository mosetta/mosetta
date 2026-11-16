import { SqlIdentityAuthorizationRequests, SqlIdentitySessions, SqlRegistry } from '../../tenancy/src/tenancy';
import { authorizationRequestContract } from '../identity/authorizationRequestContract';
import { d1Like, migrated } from './sqlite';

authorizationRequestContract('SQL authorization requests', async () => {
  const db = migrated();
  const sql = d1Like(db);
  const person = await new SqlRegistry(sql).signIn({ issuer: 'https://oidc.test', subject: 'alice', login: 'Alice' });
  await new SqlIdentitySessions(sql).create({ id: 'browser', personId: person.id, kind: 'session', label: 'Browser',
    createdAt: 1000, expiresAt: 5000, revokedAt: null }, 'a'.repeat(64), null);
  return { store: new SqlIdentityAuthorizationRequests(sql), personId: person.id, sessionId: 'browser', cleanup: () => db.close() };
});
