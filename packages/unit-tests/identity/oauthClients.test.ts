import { MemoryIdentityOAuthClients } from '../../identity/src/identity';
import { oauthClientContract } from './oauthClientContract';

oauthClientContract('Memory public OAuth clients', () => Promise.resolve({ store: new MemoryIdentityOAuthClients() }));
