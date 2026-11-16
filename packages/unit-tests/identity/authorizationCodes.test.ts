import { MemoryIdentityCodes } from '../../identity/src/identity';
import { authorizationCodeContract } from './authorizationCodeContract';

authorizationCodeContract('Memory authorization codes', () => Promise.resolve({ store: new MemoryIdentityCodes(), personId: 'alice', sessionId: 'browser' }));
