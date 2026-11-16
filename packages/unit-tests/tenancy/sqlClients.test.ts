import { SqlIdentityOAuthClients } from '../../tenancy/src/tenancy';
import { oauthClientContract } from '../identity/oauthClientContract';
import { d1Like, migrated } from './sqlite';

oauthClientContract('SQL public OAuth clients', () => {
  const db = migrated();
  return Promise.resolve({ store: new SqlIdentityOAuthClients(d1Like(db)), cleanup: () => db.close() });
});
