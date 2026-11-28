import { MemoryRegistry } from '../src/tenancy';
import { describeRegistryContract, steppingClock } from './registryContract';

describeRegistryContract('MemoryRegistry', () => new MemoryRegistry(steppingClock()));
