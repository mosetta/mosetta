import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { SqlResourceExecution } from '@mosetta/tenancy';
import type { IStoreCapability } from '@mosetta/stores';
import type { IRootContentStoreBinding, TContentPhysicalGate } from './contentExecutor';
import { ContentError } from '@mosetta/content';

interface IPhysicalPlan { readonly digest: string; readonly index: number; readonly requestDigest: string }
/** No new SQL claim or external I/O was started; all previous reads are definitive. */
export class ContentReadLimit extends ContentError {
  constructor() {
    super('TOO_LARGE', 'Content inventory exceeds the execution budget');
  }
}

/** Only Root owns this gate. A logical list has no pending outer SQL step around its physical pages. */
export class ContentExecutionIo {
  #sequence = 0;

  constructor(private readonly binding: IRootContentStoreBinding, private readonly execution: SqlResourceExecution, private readonly handle: object) {}

  get steps(): number {
    return this.#sequence;
  }

  planning(): IStoreCapability {
    return this.binding.open(this.gate());
  }

  planned(digest: string, index: number, requestDigest: string): IStoreCapability {
    return this.binding.open(this.gate({ digest, index, requestDigest }));
  }

  verification(planDigest: string): IStoreCapability {
    return this.binding.open(this.gate(undefined, planDigest));
  }

  async catalogue<T>(read: () => Promise<T>): Promise<T> {
    if (this.#sequence >= 126) throw new ContentReadLimit();
    return this.execution.step(this.handle, `catalogue-${++this.#sequence}`, await ProjectCataloguePolicy.hash('trusted-publication-catalogue'), async (checkpoint) => {
      checkpoint();
      return { confirmed: true, value: await read() };
    });
  }

  private gate(plan?: IPhysicalPlan, verify?: string): TContentPhysicalGate {
    return async (request, init, send) => {
      if (!plan && !verify && this.#sequence >= 126) throw new ContentReadLimit();
      const prepared = new Request(request, init);
      const payload = new Uint8Array(await prepared.clone().arrayBuffer());
      const bodyDigest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', payload))].map((one) => one.toString(16).padStart(2, '0')).join('');
      // Only this digest reaches SQL; signed URLs, authorization headers and bytes stay in Root memory.
      const physicalDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ method: prepared.method, url: prepared.url, redirect: prepared.redirect,
        headers: [...prepared.headers].sort(([a], [b]) => a.localeCompare(b)), bodyDigest }));
      const sequence = ++this.#sequence;
      const stepId = verify ? 'verify-plan' : `physical-${sequence}`;
      const transmit = async (checkpoint: () => void) => {
        checkpoint();
        const response = await send();
        const bytes = await response.arrayBuffer();
        if (verify && (!response.ok || await ProjectCataloguePolicy.hash(new TextDecoder().decode(bytes)) !== verify)) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return { confirmed: true as const, value: new Response([101, 204, 205, 304].includes(response.status) ? null : bytes,
          { status: response.status, statusText: response.statusText, headers: response.headers }) };
      };
      if (plan) {
        return this.execution.plannedPhysicalStep(this.handle, plan.digest, plan.index, plan.requestDigest, physicalDigest, transmit);
      }
      return this.execution.step(this.handle, stepId, physicalDigest, transmit);
    };
  }
}
