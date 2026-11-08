import {
  DiInject,
  DiServerAction,
  DiServerEndpoint,
  defineServerSide,
  ICreateSchema,
  ISecrets,
  IServerActionPayload,
  IServerEndpointCall,
  SECRETS_TOKEN,
  ServerAction,
  ServerEndpoint,
} from '@mosetta/server-action/server';
import { peekToken } from './vaultCommon';

// A module that asks the project's secrets for a value by name — what the host grants this module.
@DiServerAction(peekToken, { description: 'The value of a setting of the project, by its name', tool: { name: 'peek_setting' }, readOnly: true, address: { route: '/api/peek' } })
class PeekAction extends ServerAction<{ name: string }, { value: string | null }> {
  constructor(
    @DiInject(SECRETS_TOKEN)
    private readonly secrets: ISecrets,
  ) {
    super();
  }

  authorize() {
    return true; // a test fixture: anyone
  }

  async action({ input }: IServerActionPayload<{ name: string }>) {
    return { value: await this.secrets.get(input.name) };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ name: builder.string() });
  }
}

// A HANDLER: what an address of the site pointed at it answers — the request whole, a Response of its own.
@DiServerEndpoint('echo', { description: 'Says back what it was sent', route: '/hooks/echo' })
class EchoEndpoint extends ServerEndpoint {
  authorize() {
    return true; // a test fixture: anyone
  }

  async handle({ request, caller, endpoint }: IServerEndpointCall) {
    const body = request.method === 'POST' ? await request.text() : '';
    // the site's own key, when a program came with one: a handler may call the site's actions with it
    const keyed = /^Bearer msa_/.test(request.headers.get('authorization') ?? '');
    return new Response(JSON.stringify({ method: request.method, body, caller, endpoint, keyed }), {
      status: 201,
      headers: { 'content-type': 'application/json', 'x-echo': endpoint.handler },
    });
  }
}

// a handler that answers as a stream (server-sent events), a part at a time
@DiServerEndpoint('ticks', { description: 'Three ticks as server-sent events' })
class TicksEndpoint extends ServerEndpoint {
  authorize() {
    return true;
  }

  async handle() {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let n = 1; n <= 3; n++) {
          controller.enqueue(encoder.encode(`data: tick ${n}\n\n`));
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  }
}

export default defineServerSide({ services: [PeekAction, EchoEndpoint, TicksEndpoint] });
