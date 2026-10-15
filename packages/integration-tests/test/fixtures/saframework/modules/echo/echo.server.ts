import {
  defineServerActionsModule,
  DiServerAction,
  ICreateSchema,
  IServerActionPayload,
  ServerAction,
} from '@mosetta/server-action/server';
import { echoToken } from './echoCommon';

@DiServerAction(echoToken)
class EchoAction extends ServerAction<{ text: string }, { echoed: string }> {
  authorize() {
    return true; // a test fixture: anyone
  }

  action({ input }: IServerActionPayload<{ text: string }>) {
    return Promise.resolve({ echoed: input.text });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ text: builder.string() });
  }
}

export default defineServerActionsModule({ services: [EchoAction] });
