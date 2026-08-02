import {
  defineServerActionsModule,
  DiServerAction,
  ICreateSchema,
  IServerActionPayload,
  ServerAction,
} from '@distrojs/server-action/server';
import { echoToken } from './echoCommon';

@DiServerAction(echoToken)
class EchoAction extends ServerAction<{ text: string }, { echoed: string }> {
  action({ input }: IServerActionPayload<{ text: string }>) {
    return Promise.resolve({ echoed: input.text });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ text: builder.string() });
  }
}

export default defineServerActionsModule({ services: [EchoAction] });
