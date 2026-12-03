// A streaming action answers with events as it works: who may call it and what it takes are decided
// before the stream begins (a refusal is the usual 4xx), a throw along the way ends the stream with
// an error the reader gets, a stream with no end frame was cut, and a reader that goes away stops
// the action — its signal aborts, its later emits go nowhere.
import { describe, expect, it, vi } from 'vitest';
import { IDENTITY_HEADER, ServerActionStreamReader, ServerActionStreamToken, ServerActionToken } from '../../server-action/src/core/core';
import { ServerActionStreamClient } from '../../server-action/src/client/stream';
import { defineServerSide, DiInject, DiServerAction, DiServerStreamAction, ServerAction, ServerStreamAction, ServiceDescriber, SITE_TOKEN } from '../../server-action/src/server/server';
import type { ISiteOfCall } from '../../server-action/src/core/core';
import { HostProjectMemory } from '../../content/src/projectMemory';
import type { ICreateSchema, IServerActionAccess, IServerStreamPayload } from '../../server-action/src/server/server';

interface ICount { readonly upTo: number; readonly failAt?: number }
interface ITick { readonly n: number }

const countToken = new ServerActionStreamToken<ICount, ITick>({ actionName: 'count' });
const waitToken = new ServerActionStreamToken<{ readonly id: string }, ITick>({ actionName: 'wait' });
const plainToken = new ServerActionToken<{ readonly id: string }, { readonly id: string }>({ actionName: 'plain' });

const ran: string[] = [];
const waiting = new Map<string, { stopped: Promise<void>; emitAfter: () => void }>();

@DiServerStreamAction(countToken, { description: 'Counts up, an event a number' })
class CountAction extends ServerStreamAction<ICount, ITick> {
  authorize({ caller }: IServerActionAccess<ICount>) {
    return caller?.login === 'ann';
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ upTo: builder.number().int().min(0).max(100), failAt: builder.number().int().optional() });
  }

  async stream({ input, emit }: IServerStreamPayload<ICount, ITick>) {
    ran.push(`count ${input.upTo}`);
    for (let n = 1; n <= input.upTo; n++) {
      if (n === input.failAt) throw new Error(`no ${n} here`);
      emit({ n });
      await Promise.resolve();
    }
  }
}

@DiServerStreamAction(waitToken)
class WaitAction extends ServerStreamAction<{ readonly id: string }, ITick> {
  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string() });
  }

  async stream({ input, signal, emit }: IServerStreamPayload<{ readonly id: string }, ITick>) {
    emit({ n: 1 });
    const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    waiting.set(input.id, { stopped, emitAfter: () => emit({ n: 2 }) });
    await stopped;
  }
}

@DiServerAction(plainToken, { description: 'One answer', tool: true })
class PlainAction extends ServerAction<{ readonly id: string }, { readonly id: string }> {
  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string() });
  }

  action({ input }: { input: { readonly id: string } }) {
    return Promise.resolve({ id: input.id });
  }
}

@DiServerStreamAction(new ServerActionStreamToken<{}, ITick>({ actionName: 'memory' }))
class MemoryStreamAction extends ServerStreamAction<{}, ITick> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({}).strict();
  }

  async stream({ emit }: IServerStreamPayload<{}, ITick>) {
    emit({ n: 1 });
    await new HostProjectMemory(this.site).readNotes();
  }
}

const module = defineServerSide({ services: [CountAction, WaitAction, PlainAction, MemoryStreamAction] });
const FULL_ID = '@acme/demo@1.0.0/forms/counter/server';

/** the module as a site answers it: `fetch` of the action's address */
const asSite = (caller?: unknown): typeof fetch => (address, init) => {
  const request = new Request(new URL(address instanceof Request ? address.url : address.toString(), 'https://site.example'), init);
  const headers = new Headers(request.headers);
  if (caller !== undefined) headers.set(IDENTITY_HEADER, JSON.stringify(caller));
  return module.fetch(new Request(request, { headers }));
};

const read = async <T>(actionName: string, input: unknown, caller?: unknown, signal?: AbortSignal) => {
  const events: T[] = [];
  const end = await ServerActionStreamClient.stream<T>({ request: { fullId: FULL_ID, actionName, input }, onEvent: (e) => events.push(e), fetchImpl: asSite(caller), ...(signal ? { signal } : {}) });
  return { events, end };
};

/** a body of the given pieces, as a stream would bring them */
const bodyOf = (...pieces: string[]): ReadableStream<Uint8Array> => new ReadableStream({
  start(controller) {
    for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
    controller.close();
  },
});

describe('a streaming action', () => {
  it('sends its events as it works and ends the stream when it is done', async () => {
    const { events, end } = await read<ITick>('count', { upTo: 3 }, { login: 'ann' });
    expect(events).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(end).toEqual({});
  });

  it('is refused before the stream begins — by its schema, by its authorize — and never runs then', async () => {
    ran.length = 0;
    const invalid = await read('count', { upTo: 'many' }, { login: 'ann' });
    expect(invalid.end.error?.code).toBe('SERVER_ACTION_VALIDATION');
    const nobody = await read('count', { upTo: 2 });
    expect(nobody.end.error?.code).toBe('SERVER_ACTION_UNAUTHORIZED');
    const other = await read('count', { upTo: 2 }, { login: 'bob' });
    expect(other.end.error?.code).toBe('SERVER_ACTION_FORBIDDEN');
    expect(ran).toEqual([]);
    expect([invalid, nobody, other].every(({ events }) => events.length === 0)).toBe(true);
  });

  it('ends with an error frame when it throws along the way — the events before it stay', async () => {
    const { events, end } = await read<ITick>('count', { upTo: 5, failAt: 3 }, { login: 'ann' });
    expect(events).toEqual([{ n: 1 }, { n: 2 }]);
    expect(end.error).toEqual({ code: 'SERVER_ACTION_FAILED', message: 'no 3 here' });
  });

  it.each([{ status: 403, code: 'FORBIDDEN' }, { status: 503, code: 'IDENTITY_UNAVAILABLE' }])('preserves private callback status $status in its terminal frame without retrying or changing HTTP 200', async ({ status, code }) => {
    const outbound = { fetch: vi.fn((request: Request) => {
      expect(new URL(request.url).pathname).toBe('/__mosetta__/project-memory');
      return Promise.resolve(Response.json({ error: { code }, private: 'must not be echoed' }, { status }));
    }) };
    const answer = await module.fetch(new Request(`https://site.example/api/server-action/${FULL_ID}/memory`, { method: 'POST', body: '{}' }), { CALLER_OUTBOUND: outbound });
    expect(answer.status).toBe(200);
    const events: ITick[] = [];
    const end = await ServerActionStreamReader.read<ITick>(answer.body!, event => events.push(event));
    expect(events).toEqual([{ n: 1 }]);
    expect(end.error).toEqual({ code, status, message: 'The project memory request could not be completed' });
    expect(JSON.stringify(end)).not.toContain('must not be echoed');
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });

  it('stops when its reader stops: the signal aborts and what it emits after goes nowhere', async () => {
    const stop = new AbortController();
    const events: ITick[] = [];
    const reading = ServerActionStreamClient.stream<ITick>({
      request: { fullId: FULL_ID, actionName: 'wait', input: { id: 'w1' } },
      onEvent: (e) => {
        events.push(e);
        stop.abort();
      },
      signal: stop.signal,
      fetchImpl: asSite(),
    });
    expect(await reading).toEqual({ stopped: true });
    const run = waiting.get('w1')!;
    await run.stopped; // resolves only when the action's signal aborted
    expect(() => run.emitAfter()).not.toThrow();
    expect(events).toEqual([{ n: 1 }]);
  });

  it('is told apart from a one-answer action: its module says it streams, and it is no tool', () => {
    const { actions } = ServiceDescriber.describe([CountAction, PlainAction]);
    expect(actions.find((a) => a.name === 'count')).toEqual(expect.objectContaining({ name: 'count', description: 'Counts up, an event a number', stream: true }));
    expect(actions.find((a) => a.name === 'count')).not.toHaveProperty('tool');
    expect(actions.find((a) => a.name === 'plain')).toEqual(expect.objectContaining({ tool: 'plain' }));
    expect(actions.find((a) => a.name === 'plain')).not.toHaveProperty('stream');
  });

  it('read as a stream, a one-answer action says it is not one', async () => {
    const { end } = await read('plain', { id: 'x' });
    expect(end.error?.code).toBe('SERVER_ACTION_NOT_A_STREAM');
  });
});

describe('reading a stream', () => {
  it('takes frames split anywhere, CRLF lines, beats and multi-line data', async () => {
    const events: unknown[] = [];
    const end = await ServerActionStreamReader.read(bodyOf(': beat\r\n\r\nda', 'ta: {"n":1}\r\n\r\ndata: {"n":\ndata: 2}\n\n', ': beat\n\nevent: end\ndata: {}\n\n'), (e) => events.push(e));
    expect(events).toEqual([{ n: 1 }, { n: 2 }]);
    expect(end).toEqual({});
  });

  it('calls a stream that stops before its end frame cut', async () => {
    const events: unknown[] = [];
    const end = await ServerActionStreamReader.read(bodyOf('data: {"n":1}\n\n'), (e) => events.push(e));
    expect(events).toEqual([{ n: 1 }]);
    expect(end.error?.code).toBe('SERVER_ACTION_STREAM_CUT');
  });

  it.each([200, 399, 600, 403.5, '403', null])('ignores an invalid optional callback status %s', async status => {
    const end = await ServerActionStreamReader.read(bodyOf(`event: error\ndata: ${JSON.stringify({ code: 'FORBIDDEN', status })}\n\n`), () => undefined);
    expect(end).toEqual({ error: { code: 'FORBIDDEN' } });
  });

  it('reads the error frame as the failure it says', async () => {
    const end = await ServerActionStreamReader.read(bodyOf('event: error\ndata: {"code":"OVER_BUDGET","message":"spent"}\n\n'), () => undefined);
    expect(end).toEqual({ error: { code: 'OVER_BUDGET', message: 'spent' } });
  });
});
