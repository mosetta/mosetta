import { MemoryAccess, MemoryRegistry } from '../../tenancy/src/tenancy';
import { describeAccessContract } from './accessContract';
import { describeRegistryContract, steppingClock } from './registryContract';

describeRegistryContract('MemoryRegistry', () => new MemoryRegistry(steppingClock()));
describeAccessContract('MemoryAccess', () => ({
  access: new MemoryAccess(steppingClock()),
  alice: { id: 'u_alice', via: 'github', login: 'alice' },
  bob: { id: 'u_bob', via: 'github', login: 'bob' },
}));
