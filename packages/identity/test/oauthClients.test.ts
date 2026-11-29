import { MemoryIdentityOAuthClients } from '../src/identity';
import { oauthClientContract } from '../../unit-tests/identity/oauthClientContract';

oauthClientContract('Memory public OAuth clients', () => Promise.resolve({ store: new MemoryIdentityOAuthClients() }));
