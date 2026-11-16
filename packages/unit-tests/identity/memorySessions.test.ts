import { MemoryIdentitySessions } from '../../identity/src/identity';
import { sessionContract } from './sessionContract';

sessionContract('MemoryIdentitySessions', () => ({ store: new MemoryIdentitySessions(), alice: 'alice', bob: 'bob' }));
