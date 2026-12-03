import { defineServerSide, DiInject, DiServerAction, DiServerStreamAction, ServerAction, ServerStreamAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionAccess, IServerStreamPayload, ISiteOfCall } from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import { countToken, workToken } from './helperCommon';
import type { IWorked } from './helperCommon';

const ORDERS = '@fixture/svcshop@0.0.1/orders/server';
const TILL = '@fixture/svcshop@0.0.1/till/server';
const post = { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } };

// The service's work: called at the site that took it, it runs here — and works on that site, as
// the person the call came from, with what the site granted.
@DiServerAction(workToken)
class WorkAction extends ServerAction<{}, IWorked> {
  constructor(
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
  ) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{}>) {
    return caller?.via === 'service';
  }

  async action(): Promise<IWorked> {
    const listed = await (await this.site.fetch('/api/server-action/')).json() as { modules: { module: string }[] };
    const orders = await this.site.fetch(`/api/server-action/${ORDERS}/list`, post);
    const till = await this.site.fetch(`/api/server-action/${TILL}/open`, post);
    await till.body?.cancel();
    return {
      caller: this.caller,
      site: this.site.origin,
      delegated: this.caller?.kind === 'delegated' && !('authorization' in this.site),
      listed: listed.modules.map((m) => m.module),
      orders: [orders.status, await orders.json()],
      till: till.status,
    };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }
}

@DiServerStreamAction(countToken, { description: 'Counts up, an event a number' })
class CountAction extends ServerStreamAction<{ upTo: number }, { n: number }> {
  authorize({ caller }: IServerActionAccess<{ upTo: number }>) {
    return caller?.via === 'service';
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ upTo: builder.number().int().min(0).max(10) });
  }

  async stream({ input, emit }: IServerStreamPayload<{ upTo: number }, { n: number }>) {
    for (let n = 1; n <= input.upTo; n++) {
      emit({ n });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

export default defineServerSide({ services: [WorkAction, CountAction] });
