import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { SqlResourceExecution } from '@mosetta/tenancy';
import type { IMediaExecutionIo, IMediaIoResult, IMediaRequestDescriptor } from './storageModel';
/** Private Root physical gate. No signed URL/header/token reaches SQL, only its digest. */
export class MediaExecutionIo implements IMediaExecutionIo {
  #steps = 0;

  constructor(private readonly execution: SqlResourceExecution, private readonly handle: object) { }

  get steps(): number {
    return this.#steps;
  }

  async execute<T>(stepId: string, logicalDigest: string, requests: readonly IMediaRequestDescriptor[], send: (checkpoint: () => void) => Promise<T>): Promise<IMediaIoResult<T>> {
    if (!/^[a-f0-9]{64}$/.test(logicalDigest) || !requests.length || requests.length > 2)
      throw new IdentityError('INVALID_CONFIG');
    const requestDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ logicalDigest, requests }));
    this.#steps++;
    const value = await this.execution.step(this.handle, stepId, requestDigest, async (checkpoint) => ({ confirmed: true, value: await send(checkpoint) }));
    return { value, requestDigest };
  }
}
