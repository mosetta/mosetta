import { MemoryIdentityAuthorizationRequests } from '../src/identity';
import { authorizationRequestContract } from '../../unit-tests/identity/authorizationRequestContract';

authorizationRequestContract('Memory authorization requests', () => Promise.resolve({ store: new MemoryIdentityAuthorizationRequests(), personId: 'alice', sessionId: 'browser' }));
