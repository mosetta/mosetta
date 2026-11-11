import { defineServerSide, DiInject, DiServerAction, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionAccess } from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import { listToken } from './ordersCommon';

// The shop's own orders: a person signed in may list them — the shop's editor, or a service the
// shop took, working for one.
@DiServerAction(listToken, { description: 'The shop\'s orders', tool: { name: 'list_orders' }, readOnly: true })
class ListAction extends ServerAction<{}, { by: ICaller | null; orders: string[] }> {
  constructor(@DiInject(CALLER_TOKEN) private readonly caller: ICaller | null) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{}>) {
    return typeof caller?.login === 'string';
  }

  action() {
    return Promise.resolve({ by: this.caller, orders: ['#1 stickers', '#2 mugs'] });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }
}

export default defineServerSide({ services: [ListAction] });
