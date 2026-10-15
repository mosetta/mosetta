import {
  defineServerActionsModule,
  DiServerAction,
  ICreateSchema,
  IServerActionPayload,
  ServerAction,
} from '@mosetta/server-action/server';
import { ServerActionToken } from '@mosetta/server-action/core';

// The real monolith behind the actiondemo component: during an ssr render
// the ISOLATE calls it over the SAME /api/server-action endpoint the browser uses — full loop
// runner → ssr isolate → runner → action isolate. Matching is by route (fullId + actionName),
// so the server declares its own token with the same actionName.
const greetToken = new ServerActionToken<{ q: string }, { answer: string }>({ actionName: 'greet' });

@DiServerAction(greetToken)
class GreetAction extends ServerAction<{ q: string }, { answer: string }> {
  authorize() {
    return true; // a test fixture: anyone
  }

  action({ input }: IServerActionPayload<{ q: string }>) {
    return Promise.resolve({ answer: `greetings-${input.q}` });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ q: builder.string() });
  }
}

export default defineServerActionsModule({ services: [GreetAction] });
