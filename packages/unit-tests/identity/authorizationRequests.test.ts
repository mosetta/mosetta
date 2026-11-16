import { MemoryIdentityAuthorizationRequests } from '../../identity/src/identity';
import { authorizationRequestContract } from './authorizationRequestContract';

authorizationRequestContract('Memory authorization requests', () => Promise.resolve({ store: new MemoryIdentityAuthorizationRequests(), personId: 'alice', sessionId: 'browser' }));
