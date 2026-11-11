import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionAccess } from '@mosetta/server-action/server';
import { openToken } from './tillCommon';

// The shop's till: never granted to a service — the test checks a service cannot reach it.
@DiServerAction(openToken, { description: 'Opens the till' })
class OpenAction extends ServerAction<{}, { opened: boolean }> {
  authorize({ caller }: IServerActionAccess<{}>) {
    return typeof caller?.login === 'string';
  }

  action() {
    return Promise.resolve({ opened: true });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }
}

export default defineServerSide({ services: [OpenAction] });
