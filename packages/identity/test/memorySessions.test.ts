import { MemoryIdentitySessions } from '../src/identity';
import { sessionContract } from '../../unit-tests/identity/sessionContract';

sessionContract('MemoryIdentitySessions', () => ({ store: new MemoryIdentitySessions(), alice: 'alice', bob: 'bob' }));
