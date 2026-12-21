import { defineServerSide, DiInject, DiServerAction, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionPayload } from '@mosetta/server-action/server';
import { ServerActionToken } from '@mosetta/server-action/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';

const echo = new ServerActionToken<{ path: string }, unknown>({ serverModuleName: 'requestCaps', actionName: 'echo' });
let calls = 0;

@DiServerAction(echo)
class Echo extends ServerAction<{ path: string }, unknown> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ path: builder.string() });
  }

  async action({ input }: IServerActionPayload<{ path: string }>) {
    // Capture this invocation before another request enters the same warm isolate.
    const invocation = ++calls;
    let reply: unknown = null;
    let blocked: string | null = null;
    try {
      reply = await (await this.site.fetch(input.path)).json();
    } catch (error) {
      blocked = error instanceof Error ? error.message : 'callback failed';
    }
    return { calls: invocation, reply, blocked, transferable: 'authorization' in this.site || 'key' in (this.site.code ?? {}) };
  }
}

export default defineServerSide({ services: [Echo] });
