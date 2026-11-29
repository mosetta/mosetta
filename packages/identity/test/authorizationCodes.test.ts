import { MemoryIdentityCodes } from '../src/identity';
import { authorizationCodeContract } from '../../unit-tests/identity/authorizationCodeContract';

authorizationCodeContract('Memory authorization codes', () => Promise.resolve({ store: new MemoryIdentityCodes(), personId: 'alice', sessionId: 'browser' }));
