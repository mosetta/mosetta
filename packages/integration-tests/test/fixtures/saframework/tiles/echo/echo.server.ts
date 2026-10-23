import {
  defineServerSide,
  DiServerAction,
  ICreateSchema,
  IServerActionPayload,
  ServerAction,
} from '@mosetta/server-action/server';
import { echoToken, whenceToken } from './echoCommon';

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

@DiServerAction(whenceToken)
class WhenceAction extends ServerAction<{}, { block: IServerActionPayload<{}>['block'] }> {
  authorize() {
    return true; // a test fixture: anyone
  }

  action({ block }: IServerActionPayload<{}>) {
    return Promise.resolve({ block });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }
}

export default defineServerSide({ services: [EchoAction, WhenceAction] });
