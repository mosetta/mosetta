import { MemoryAccess, MemoryRegistry } from '../../tenancy/src/tenancy';
import { describeAccessContract } from './accessContract';
import { describeRegistryContract, steppingClock } from './registryContract';

describeRegistryContract('MemoryRegistry', () => new MemoryRegistry(steppingClock()));
describeAccessContract('MemoryAccess', () => new MemoryAccess(steppingClock()));
