import {
  defineServerSide,
  DiServerAction,
  DiServerStreamAction,
  ICreateSchema,
  IServerActionPayload,
  IServerStreamPayload,
  ServerAction,
  ServerStreamAction,
} from '@mosetta/server-action/server';
import { countToken, echoToken, stoppedToken, waitToken, whenceToken } from './echoCommon';

// the waits whose reader went away — kept by the isolate between calls
const stopped = new Set<string>();
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

@DiServerAction(whenceToken, { capabilities: ['block.settings'] })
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

@DiServerStreamAction(countToken, { description: 'Counts up, an event a number' })
class CountAction extends ServerStreamAction<{ upTo: number }, { n: number }> {
  authorize() {
    return true; // a test fixture: anyone
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ upTo: builder.number().int().min(0).max(20) });
  }

  async stream({ input, emit }: IServerStreamPayload<{ upTo: number }, { n: number }>) {
    for (let n = 1; n <= input.upTo; n++) {
      emit({ n });
      await pause(30);
    }
  }
}

@DiServerStreamAction(waitToken)
class WaitAction extends ServerStreamAction<{ id: string }, { n: number }> {
  authorize() {
    return true; // a test fixture: anyone
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string() });
  }

  async stream({ input, signal, emit }: IServerStreamPayload<{ id: string }, { n: number }>) {
    emit({ n: 1 });
    // quiet from here on — nothing written that could fail; ten seconds at most: a reader that never
    // leaves is a test that failed, not a stuck isolate
    await Promise.race([pause(10_000), new Promise((resolve) => signal.addEventListener('abort', resolve))]);
    if (signal.aborted) stopped.add(input.id);
  }
}

@DiServerAction(stoppedToken)
class StoppedAction extends ServerAction<{ id: string }, { stopped: boolean }> {
  authorize() {
    return true; // a test fixture: anyone
  }

  action({ input }: IServerActionPayload<{ id: string }>) {
    return Promise.resolve({ stopped: stopped.has(input.id) });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string() });
  }
}

export default defineServerSide({ services: [EchoAction, WhenceAction, CountAction, WaitAction, StoppedAction] });
