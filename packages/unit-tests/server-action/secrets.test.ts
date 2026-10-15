// What an action may ask of its host besides its input: the project's secrets by name (through the
// capability the host granted, or a refusal that says there is none) and the request it answers.
import { describe, expect, it } from 'vitest';
import { ServerActionToken } from '../../server-action/src/core/core';
import {
  defineServerActionsModule,
  DiInject,
  DiServerAction,
  REQUEST_TOKEN,
  SECRETS_TOKEN,
  ServerAction,
} from '../../server-action/src/server/server';
import type { ICreateSchema, IServerActionPayload, ISecrets } from '../../server-action/src/server/server';

const peekToken = new ServerActionToken<{ name: string }, { value: string | null; address: string | null }>({ actionName: 'peek' });

@DiServerAction(peekToken)
class PeekAction extends ServerAction<{ name: string }, { value: string | null; address: string | null }> {
  constructor(
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize() {
    return true;
  }

  async action({ input }: IServerActionPayload<{ name: string }>) {
    return { value: await this.secrets.get(input.name), address: this.request.headers.get('cf-connecting-ip') };
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ name: builder.string() });
  }
}

const module = defineServerActionsModule({ services: [PeekAction] });
const call = (env: Record<string, unknown> | undefined, name = 'D1_TOKEN') => module.fetch(new Request('https://acme.mosetta.app/api/server-action/_ns_acme_t_server_n_booking_v_1/peek', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
  body: JSON.stringify({ name }),
}), env);

describe('an action\'s secrets and request', () => {
  it('asks the host\'s capability by name, and reads the request it answers', async () => {
    const asked: string[] = [];
    const SECRETS = { get: (name: string) => {
      asked.push(name);
      return Promise.resolve(name === 'D1_TOKEN' ? 'tok-123' : null);
    } };
    expect(await (await call({ SECRETS })).json()).toEqual({ value: 'tok-123', address: '203.0.113.7' });
    expect(await (await call({ SECRETS }, 'NOTHING')).json()).toEqual({ value: null, address: '203.0.113.7' });
    expect(asked).toEqual(['D1_TOKEN', 'NOTHING']);
  });

  it('where the host grants no secrets, asking for one fails and says why', async () => {
    const res = await call(undefined);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED', message: expect.stringMatching(/no secrets here.*D1_TOKEN/) as unknown } });
  });
});
